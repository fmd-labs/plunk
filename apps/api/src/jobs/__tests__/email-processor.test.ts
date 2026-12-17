import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {EmailSourceType, EmailStatus, TrackingMode} from '@plunk/db';
import {DelayedError, Job, Worker} from 'bullmq';
import {factories, getPrismaClient} from '../../../../../test/helpers';
import {prisma as runtimePrisma} from '../../database/prisma.js';
import {EventService} from '../../services/EventService.js';
import {emailQueue} from '../../jobs/queues.js';
import {startWorker} from '../job.js';
import {emailJob, processEmailJob} from '../email-processor';

const sesMocks = vi.hoisted(() => ({
  getSendingQuota: vi.fn(),
  sendRaw: vi.fn(),
}));

// Messages are built for real; only the submission to SES is faked.
vi.mock('../../services/SESService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/SESService.js')>()),
  ...sesMocks,
}));

// Mock MeterService
vi.mock('../../services/MeterService.js', () => ({
  MeterService: {
    recordDelivered: vi.fn().mockResolvedValue(undefined),
  },
}));

async function waitForEmailStatus(emailId: string, status: EmailStatus) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const email = await getPrismaClient().email.findUniqueOrThrow({where: {id: emailId}});
    if (email.status === status) return email;
    await new Promise(resolve => setTimeout(resolve, 25));
  }

  throw new Error(`Email ${emailId} did not reach ${status}`);
}

async function waitForJobState(job: {getState(): Promise<string>}, state: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await job.getState()) === state) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }

  throw new Error(`Job did not reach ${state}`);
}

describe('Email Processor', () => {
  let projectId: string;
  const prisma = getPrismaClient();

  beforeEach(async () => {
    sesMocks.getSendingQuota.mockReset().mockResolvedValue({
      maxSendRate: 14,
      sentLast24Hours: 0,
      max24HourSend: 200,
    });
    sesMocks.sendRaw.mockReset().mockResolvedValue({messageId: 'mock-message-id'});
    const {project} = await factories.createUserWithProject({}, {tracking: TrackingMode.ENABLED});
    projectId = project.id;
  });

  // Some tests queue one-time failures on shared clients; a test that fails early must not leave
  // them to the next one.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Email Processing', () => {
    it('should retry SES after the first failure and succeed on the second attempt', async () => {
      const contact = await factories.createContact({projectId});
      const email = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.TRANSACTIONAL,
        status: EmailStatus.PENDING,
      });
      const retryableSesError = Object.assign(new Error('transient SES failure'), {
        $metadata: {httpStatusCode: 503},
      });
      sesMocks.sendRaw.mockRejectedValueOnce(retryableSesError).mockResolvedValueOnce({messageId: 'ses-retry-success'});
      const worker = await startWorker(emailJob);

      try {
        await emailQueue.add(
          'send-email',
          {emailId: email.id},
          {
            jobId: `retry-success-${email.id}`,
            attempts: 2,
            backoff: {type: 'fixed', delay: 10},
          },
        );

        await expect(waitForEmailStatus(email.id, EmailStatus.SENT)).resolves.toMatchObject({
          status: EmailStatus.SENT,
          messageId: 'ses-retry-success',
          error: null,
        });
      } finally {
        await worker.close();
      }

      expect(sesMocks.sendRaw).toHaveBeenCalledTimes(2);
    });

    it('should record FAILED only when SES attempts are exhausted', async () => {
      const contact = await factories.createContact({projectId});
      const email = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.TRANSACTIONAL,
        status: EmailStatus.PENDING,
      });
      sesMocks.sendRaw.mockRejectedValue(
        Object.assign(new Error('terminal SES failure'), {$metadata: {httpStatusCode: 503}}),
      );
      const worker = await startWorker(emailJob);

      try {
        await emailQueue.add(
          'send-email',
          {emailId: email.id},
          {
            jobId: `retry-exhausted-${email.id}`,
            attempts: 2,
            backoff: {type: 'fixed', delay: 10},
          },
        );

        await waitForEmailStatus(email.id, EmailStatus.FAILED);
      } finally {
        await worker.close();
      }

      expect(sesMocks.sendRaw).toHaveBeenCalledTimes(2);
      await expect(prisma.email.findUniqueOrThrow({where: {id: email.id}})).resolves.toMatchObject({
        status: EmailStatus.FAILED,
        error: 'terminal SES failure',
      });
    });

    it('should finalize a checkpointed SES acceptance after the database recovers', async () => {
      const contact = await factories.createContact({projectId});
      const email = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.TRANSACTIONAL,
        status: EmailStatus.PENDING,
      });
      sesMocks.sendRaw.mockImplementationOnce(async () => {
        // The SENDING write already succeeded. Fail both attempts to persist the
        // accepted message so the BullMQ retry must recover it from job data.
        vi.spyOn(runtimePrisma.email, 'updateMany')
          .mockRejectedValueOnce(new Error('database unavailable'))
          .mockRejectedValueOnce(new Error('database still unavailable'));
        return {messageId: 'ses-checkpointed'};
      });
      const worker = await startWorker(emailJob);

      try {
        await emailQueue.add(
          'send-email',
          {emailId: email.id},
          {
            jobId: `accepted-checkpoint-${email.id}`,
            attempts: 2,
            backoff: {type: 'fixed', delay: 10},
          },
        );

        await expect(waitForEmailStatus(email.id, EmailStatus.SENT)).resolves.toMatchObject({
          status: EmailStatus.SENT,
          messageId: 'ses-checkpointed',
        });
      } finally {
        await worker.close();
      }

      expect(sesMocks.sendRaw).toHaveBeenCalledOnce();
    });

    it('should record a checkpointed SES acceptance without spending an attempt', async () => {
      const contact = await factories.createContact({projectId});
      const email = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.TRANSACTIONAL,
        status: EmailStatus.PENDING,
      });
      sesMocks.sendRaw.mockImplementationOnce(async () => {
        vi.spyOn(runtimePrisma.email, 'updateMany')
          .mockRejectedValueOnce(new Error('database unavailable'))
          .mockRejectedValueOnce(new Error('database still unavailable'));
        return {messageId: 'ses-single-attempt'};
      });
      const worker = await startWorker(emailJob);

      try {
        // A single attempt: the run that records the acceptance must not need a second one.
        const job = await emailQueue.add(
          'send-email',
          {emailId: email.id},
          {jobId: `single-attempt-${email.id}`, attempts: 1},
        );

        await expect(waitForEmailStatus(email.id, EmailStatus.SENT)).resolves.toMatchObject({
          messageId: 'ses-single-attempt',
        });
        await waitForJobState(job, 'completed');
        // Only the run that completed it counts: the wait for the database spent no attempt.
        expect((await emailQueue.getJob(job.id!))?.attemptsMade).toBe(1);
      } finally {
        await worker.close();
      }

      expect(sesMocks.sendRaw).toHaveBeenCalledOnce();
    });

    it('should record an SES acceptance ahead of the emails waiting to be sent', async () => {
      const contact = await factories.createContact({projectId});
      const email = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.CAMPAIGN,
        status: EmailStatus.PENDING,
      });
      sesMocks.sendRaw.mockImplementationOnce(async () => {
        vi.spyOn(runtimePrisma.email, 'updateMany')
          .mockRejectedValueOnce(new Error('database unavailable'))
          .mockRejectedValueOnce(new Error('database still unavailable'));
        return {messageId: 'ses-behind-a-backlog'};
      });
      const queued = await emailQueue.add(
        'send-email',
        {emailId: email.id},
        {jobId: `backlog-${email.id}`, priority: 10},
      );
      const worker = new Worker(emailQueue.name, null, {connection: emailQueue.opts.connection, autorun: false});

      try {
        const run = (await worker.getNextJob('first-run', {block: false}))!;
        await expect(processEmailJob(run, 'first-run')).rejects.toBeInstanceOf(DelayedError);
        // A campaign's worth of emails is queued at the same priority while the run waits.
        await emailQueue.addBulk(
          Array.from({length: 20}, (_, index) => ({
            name: 'send-email',
            data: {emailId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`},
            opts: {jobId: `backlog-${email.id}-${index}`, priority: 10},
          })),
        );
        await new Promise(resolve => setTimeout(resolve, 1_100));

        const next = (await worker.getNextJob('second-run', {block: false}))!;
        expect(next.id).toBe(queued.id);
        await processEmailJob(next, 'second-run');
      } finally {
        await worker.close();
      }

      await expect(waitForEmailStatus(email.id, EmailStatus.SENT)).resolves.toMatchObject({
        messageId: 'ses-behind-a-backlog',
      });
      expect(sesMocks.sendRaw).toHaveBeenCalledOnce();
    });

    it('should fail an email whose job stalled too often, without running it', async () => {
      const contact = await factories.createContact({projectId});
      const created = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.TRANSACTIONAL,
        status: EmailStatus.SENDING,
      });
      // Claimed long enough ago that no run of it can still be sending it.
      const email = await prisma.email.update({
        where: {id: created.id},
        data: {updatedAt: new Date(Date.now() - 3 * 60_000)},
      });
      const job = await emailQueue.add('send-email', {emailId: email.id}, {jobId: `stalled-${email.id}`});
      // What BullMQ records on a job whose runs stalled more often than allowed: the next worker to
      // take it fails it without running it.
      await (await emailQueue.client).hset(emailQueue.toKey(job.id!), 'defa', 'job stalled more than allowable limit');
      const worker = await startWorker(emailJob);

      try {
        await expect(waitForEmailStatus(email.id, EmailStatus.FAILED)).resolves.toMatchObject({
          error: 'SES outcome unknown: job stalled more than allowable limit; not retried to avoid a duplicate',
        });
      } finally {
        await worker.close();
      }

      expect(sesMocks.sendRaw).not.toHaveBeenCalled();
    });

    it('should record a message SES accepted whose job stalled too often', async () => {
      const contact = await factories.createContact({projectId});
      const email = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.TRANSACTIONAL,
        status: EmailStatus.SENDING,
      });
      const job = await emailQueue.add(
        'send-email',
        {emailId: email.id, acceptedBySes: {messageId: 'ses-stalled', sentAt: new Date().toISOString()}},
        {jobId: `stalled-accepted-${email.id}`},
      );
      await (await emailQueue.client).hset(emailQueue.toKey(job.id!), 'defa', 'job stalled more than allowable limit');
      const worker = await startWorker(emailJob);

      try {
        await expect(waitForEmailStatus(email.id, EmailStatus.SENT)).resolves.toMatchObject({messageId: 'ses-stalled'});
      } finally {
        await worker.close();
      }

      expect(sesMocks.sendRaw).not.toHaveBeenCalled();
    });

    it('should fail visibly when neither the acceptance checkpoint nor database writes succeed', async () => {
      const contact = await factories.createContact({projectId});
      const email = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.TRANSACTIONAL,
        status: EmailStatus.PENDING,
      });
      vi.spyOn(Job.prototype, 'updateData')
        .mockRejectedValueOnce(new Error('redis unavailable'))
        .mockRejectedValueOnce(new Error('redis still unavailable'));
      sesMocks.sendRaw.mockImplementationOnce(async () => {
        vi.spyOn(runtimePrisma.email, 'updateMany')
          .mockRejectedValueOnce(new Error('database unavailable'))
          .mockRejectedValueOnce(new Error('database still unavailable'));
        return {messageId: 'ses-uncheckpointed'};
      });
      const waits = vi.spyOn(Job.prototype, 'moveToDelayed');
      const worker = await startWorker(emailJob);

      try {
        const job = await emailQueue.add(
          'send-email',
          {emailId: email.id},
          {
            jobId: `uncheckpointed-acceptance-${email.id}`,
            attempts: 2,
            backoff: {type: 'fixed', delay: 10},
          },
        );

        // The retry finds the email claimed moments ago and waits for the run that claimed it.
        await vi.waitFor(() => expect(waits).toHaveBeenCalledOnce(), {timeout: 5_000});
        expect((await prisma.email.findUniqueOrThrow({where: {id: email.id}})).status).toBe(EmailStatus.SENDING);

        // Once that run has had its time, the outcome is unknown.
        await prisma.email.update({where: {id: email.id}, data: {updatedAt: new Date(Date.now() - 3 * 60_000)}});
        await (await emailQueue.getJob(job.id!))!.promote();
        await waitForEmailStatus(email.id, EmailStatus.FAILED);
      } finally {
        await worker.close();
      }

      expect(sesMocks.sendRaw).toHaveBeenCalledOnce();
      await expect(prisma.email.findUniqueOrThrow({where: {id: email.id}})).resolves.toMatchObject({
        status: EmailStatus.FAILED,
        error: 'SES outcome unknown: an earlier attempt stopped while sending it; not retried to avoid a duplicate',
      });
    });

    it('should not retry an ambiguous SES transport failure', async () => {
      const contact = await factories.createContact({projectId});
      const email = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.TRANSACTIONAL,
        status: EmailStatus.PENDING,
      });
      sesMocks.sendRaw.mockRejectedValue(new Error('socket closed before the response'));
      const worker = await startWorker(emailJob);

      try {
        const job = await emailQueue.add(
          'send-email',
          {emailId: email.id},
          {
            jobId: `ambiguous-ses-${email.id}`,
            attempts: 2,
            backoff: {type: 'fixed', delay: 10},
          },
        );

        await waitForJobState(job, 'failed');
      } finally {
        await worker.close();
      }

      expect(sesMocks.sendRaw).toHaveBeenCalledOnce();
      await expect(prisma.email.findUniqueOrThrow({where: {id: email.id}})).resolves.toMatchObject({
        status: EmailStatus.FAILED,
        error: 'SES outcome unknown: socket closed before the response; not retried to avoid a duplicate',
      });
    });

    it('should not resubmit an email when post-send processing fails', async () => {
      const contact = await factories.createContact({projectId});
      const email = await factories.createEmail(projectId, contact.id, {
        sourceType: EmailSourceType.TRANSACTIONAL,
        status: EmailStatus.PENDING,
      });
      sesMocks.sendRaw.mockResolvedValue({messageId: 'ses-already-accepted'});
      vi.spyOn(EventService, 'trackEvent').mockRejectedValueOnce(new Error('event persistence failed'));
      const worker = await startWorker(emailJob);

      try {
        const job = await emailQueue.add(
          'send-email',
          {emailId: email.id},
          {
            jobId: `post-send-failure-${email.id}`,
            attempts: 2,
            backoff: {type: 'fixed', delay: 10},
          },
        );

        // The steps after the SENT write are best-effort: the message is out, so the
        // job completes and the email stays SENT without an error.
        await waitForJobState(job, 'completed');
      } finally {
        await worker.close();
      }

      expect(sesMocks.sendRaw).toHaveBeenCalledOnce();
      await expect(prisma.email.findUniqueOrThrow({where: {id: email.id}})).resolves.toMatchObject({
        status: EmailStatus.SENT,
        messageId: 'ses-already-accepted',
        error: null,
      });
    });
  });
});
