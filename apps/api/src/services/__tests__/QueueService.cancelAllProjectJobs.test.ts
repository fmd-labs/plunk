import {EmailSourceType, EmailStatus} from '@plunk/db';
import {ProjectStatusService} from '../ProjectStatusService.js';
import {emailQueue} from '../../jobs/queues.js';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {factories, getPrismaClient} from '../../../../../test/helpers';
import {QueueService, storedPriority} from '../QueueService';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ProjectStatusService.pause', () => {
  const prisma = getPrismaClient();

  beforeEach(async () => {
    await emailQueue.obliterate({force: true});
  });

  async function pendingEmail(projectId: string) {
    const contact = await factories.createContact({projectId});
    return factories.createEmail(projectId, contact.id, {status: EmailStatus.PENDING});
  }

  it('fails queued emails of a disabled project, prioritized ones included', async () => {
    const {project} = await factories.createUserWithProject();
    const {project: other} = await factories.createUserWithProject();
    const transactional = await pendingEmail(project.id);
    const campaign = await pendingEmail(project.id);
    const delayed = await pendingEmail(project.id);
    const othersEmail = await pendingEmail(other.id);
    // Queued as the send paths queue them: every email job has a priority.
    await QueueService.queueEmail(transactional.id, EmailSourceType.TRANSACTIONAL);
    await QueueService.queueEmail(campaign.id, EmailSourceType.CAMPAIGN);
    await QueueService.queueEmail(delayed.id, EmailSourceType.WORKFLOW, 60_000);
    await QueueService.queueEmail(othersEmail.id, EmailSourceType.TRANSACTIONAL);
    expect(await emailQueue.getJobCounts('prioritized', 'delayed')).toEqual({prioritized: 3, delayed: 1});

    await ProjectStatusService.pause(project.id, 'MANUAL');

    for (const email of [transactional, campaign, delayed]) {
      expect(await emailQueue.getJob(`email-${email.id}`)).toBeDefined();
      expect(await prisma.email.findUniqueOrThrow({where: {id: email.id}})).toMatchObject({
        status: EmailStatus.FAILED,
        error: 'Project is disabled',
      });
    }
    expect(await emailQueue.getJob(`email-${othersEmail.id}`)).toBeDefined();
    expect((await prisma.email.findUniqueOrThrow({where: {id: othersEmail.id}})).status).toBe(EmailStatus.PENDING);
  });

  it('keeps a job that checkpointed an SES acceptance, which records the message as sent', async () => {
    const {project} = await factories.createUserWithProject();
    const contact = await factories.createContact({projectId: project.id});
    const accepted = await factories.createEmail(project.id, contact.id, {status: EmailStatus.SENDING});
    await emailQueue.add(
      'send-email',
      {emailId: accepted.id, acceptedBySes: {messageId: 'ses-accepted', sentAt: new Date().toISOString()}},
      {jobId: `email-${accepted.id}`, delay: 60_000},
    );

    await ProjectStatusService.pause(project.id, 'MANUAL');

    expect(await emailQueue.getJob(`email-${accepted.id}`)).toBeDefined();
    expect((await prisma.email.findUniqueOrThrow({where: {id: accepted.id}})).status).toBe(EmailStatus.SENDING);
  });

  it('keeps the retry of an email left SENDING, which records its outcome', async () => {
    const {project} = await factories.createUserWithProject();
    const contact = await factories.createContact({projectId: project.id});
    const sending = await factories.createEmail(project.id, contact.id, {status: EmailStatus.SENDING});
    await QueueService.queueEmail(sending.id, EmailSourceType.TRANSACTIONAL, 60_000);

    await ProjectStatusService.pause(project.id, 'MANUAL');

    expect(await emailQueue.getJob(`email-${sending.id}`)).toBeDefined();
  });
});

describe('storedPriority', () => {
  it('reads the priority an email was sent with, and nothing else', () => {
    expect(storedPriority({'X-Plunk-Priority': 'low', 'X-Custom': 'x'})).toBe('low');
    expect(storedPriority({'X-Plunk-Priority': 'toString'})).toBeUndefined();
    expect(storedPriority({'X-Plunk-Priority': 1})).toBeUndefined();
    expect(storedPriority(null)).toBeUndefined();
    expect(storedPriority(['low'])).toBeUndefined();
  });
});
