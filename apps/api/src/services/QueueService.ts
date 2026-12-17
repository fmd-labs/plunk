import type {
  BulkContactActionResult,
  BulkContactActionSelector,
  ContactImportResult,
  ContactJobStatus,
} from '@plunk/types';
import {EmailSourceType} from '@plunk/db';
import type {Job, Queue} from 'bullmq';
import signale from 'signale';

import type {
  BulkContactActionJobData,
  CampaignBatchJobData,
  CardVerificationJobData,
  ContactImportJobData,
  MeterEventJobData,
  ScheduledCampaignJobData,
  SendEmailJobData,
  WorkflowStepJobData,
} from '../jobs/jobData.js';
import {
  bulkContactQueue,
  campaignCancelCleanupQueue,
  campaignQueue,
  cardVerificationQueue,
  emailQueue,
  importQueue,
  meterQueue,
  scheduledQueue,
  workflowQueue,
} from '../jobs/queues.js';

import {CAMPAIGN_EMAIL_PRIORITY} from '../app/constants.js';
import {PRIORITY_HEADER} from './EmailHeaderService.js';

/**
 * The priorities a sender can ask for, as BullMQ priorities (lower goes first). They line up with
 * the defaults below: `high` is where transactional emails go, `normal` workflow emails, `low`
 * campaign emails at the default `CAMPAIGN_EMAIL_PRIORITY` (fork D36).
 */
export const SEND_PRIORITIES = {high: 1, normal: 5, low: 10} as const;

export type SendPriority = keyof typeof SEND_PRIORITIES;

/** The priority stored in an email's headers (see `PRIORITY_HEADER`), if they hold one. */
export function storedPriority(headers: unknown): SendPriority | undefined {
  const value =
    headers && typeof headers === 'object' && !Array.isArray(headers)
      ? (headers as Record<string, unknown>)[PRIORITY_HEADER]
      : undefined;
  return typeof value === 'string' && Object.hasOwn(SEND_PRIORITIES, value) ? (value as SendPriority) : undefined;
}

function emailPriorityFor(sourceType: EmailSourceType): number {
  switch (sourceType) {
    case EmailSourceType.TRANSACTIONAL:
      return 1;
    case EmailSourceType.WORKFLOW:
      return 5;
    case EmailSourceType.CAMPAIGN:
      return CAMPAIGN_EMAIL_PRIORITY;
    default:
      return 5;
  }
}

/**
 * The job of a queue whose data is scoped to a project, or null when it does not exist or
 * belongs to another project.
 */
async function ownedJobStatus<Result>(
  queue: Queue,
  jobId: string,
  projectId: string,
): Promise<(ContactJobStatus<Result> & {data: unknown}) | null> {
  const job = await queue.getJob(jobId);

  if (!job || job.data.projectId !== projectId) {
    return null;
  }

  return {
    id: job.id,
    state: await job.getState(),
    progress: Number(job.progress),
    result: job.returnvalue,
    data: job.data,
    failedReason: job.failedReason,
  };
}

export class QueueService {
  /**
   * Add email to queue for sending.
   *
   * Transactional emails jump the queue ahead of workflow and campaign sends
   * via BullMQ's priority (lower number = higher precedence). This prevents
   * latency-sensitive sends (login codes, password resets) from queuing behind
   * large campaign bursts on the shared `email` queue.
   */
  public static async queueEmail(
    emailId: string,
    sourceType: EmailSourceType,
    delay?: number,
    priority?: SendPriority,
  ): Promise<Job<SendEmailJobData>> {
    return emailQueue.add(
      'send-email',
      {emailId},
      {
        delay,
        jobId: `email-${emailId}`,
        priority: priority ? SEND_PRIORITIES[priority] : emailPriorityFor(sourceType),
      },
    );
  }

  /**
   * Move a scheduled email's job to its new time. The job normally still waits in the delayed
   * set. If it is gone or can no longer be moved, a fresh one is added under a new id, since
   * BullMQ ignores an add whose id it still remembers; whichever job fires at the wrong time
   * finds the email not yet due and does nothing.
   */
  public static async rescheduleEmail(emailId: string, delay: number, priority?: SendPriority): Promise<void> {
    const job = await emailQueue.getJob(`email-${emailId}`);

    try {
      if (job && (await job.isDelayed())) {
        await job.changeDelay(delay);
        return;
      }
      // Fork (D25): an email's job keeps the id `email-<id>`, under which the stalled-email sweep
      // and the retries look for it. A job no worker holds is replaced under that id; only one a
      // worker holds right now leaves the new time to a job of its own.
      if (job && !(await job.isActive())) {
        await job.remove();
        await this.queueEmail(emailId, EmailSourceType.TRANSACTIONAL, delay, priority);
        return;
      }
      if (!job) {
        await this.queueEmail(emailId, EmailSourceType.TRANSACTIONAL, delay, priority);
        return;
      }
    } catch (error) {
      signale.warn(`[QUEUE] Could not move the job of email ${emailId}, adding a new one:`, error);
    }

    await emailQueue.add(
      'send-email',
      {emailId},
      {
        delay,
        jobId: `email-${emailId}-${Date.now()}`,
        priority: priority ? SEND_PRIORITIES[priority] : emailPriorityFor(EmailSourceType.TRANSACTIONAL),
      },
    );
  }

  /**
   * Drop the queued job of an email that will no longer be sent. Best effort: a job the
   * worker has just picked up cannot be removed, and finds the email no longer sendable.
   */
  public static async removeEmailJob(emailId: string): Promise<void> {
    try {
      const job = await emailQueue.getJob(`email-${emailId}`);

      if (job && ((await job.isDelayed()) || (await job.isWaiting()))) {
        await job.remove();
      }
    } catch (error) {
      signale.warn(`[QUEUE] Could not remove the job of email ${emailId}:`, error);
    }
  }

  /**
   * Re-queue a scheduled email whose time has passed but whose job was lost. Fork (D25): under its
   * own id `email-<id>`, as every email job is; a finished job under that id is removed first, as the
   * queue would not take a new one, and a job still waiting or running is left to send it.
   */
  public static async requeueScheduledEmail(emailId: string, priority?: SendPriority): Promise<void> {
    const job = await emailQueue.getJob(`email-${emailId}`);
    if (job) {
      const state = await job.getState();
      if (state !== 'completed' && state !== 'failed' && state !== 'unknown') {
        return;
      }
      await job.remove();
    }
    await this.queueEmail(emailId, EmailSourceType.TRANSACTIONAL, undefined, priority);
  }

  /**
   * Add campaign batch to queue for processing; after `delay` ms for a paced campaign (fork D36). The
   * job id names the send (fork D36), so a send after a revert to draft never collides with a batch of
   * the one before, still delayed or kept among the completed jobs.
   */
  public static async queueCampaignBatch(
    data: CampaignBatchJobData,
    delay?: number,
  ): Promise<Job<CampaignBatchJobData>> {
    const send = data.sendId ?? data.sendToken ?? 0;
    return campaignQueue.add('process-batch', data, {
      jobId: `campaign-${data.campaignId}-${send}-batch-${data.batchNumber}`,
      delay,
    });
  }
  public static async queueWorkflowStep(
    executionId: string,
    stepId: string,
    delay?: number,
  ): Promise<Job<WorkflowStepJobData>> {
    return workflowQueue.add(
      'process-step',
      {executionId, stepId, type: 'process-step'},
      {
        delay,
        jobId: `workflow-${executionId}-${stepId}`,
      },
    );
  }

  /**
   * Queue the end of a DELAY step that has no step after it, so the execution completes
   * when the delay runs out instead of staying WAITING forever
   */
  public static async queueWorkflowDelayEnd(
    executionId: string,
    stepId: string,
    stepExecutionId: string,
    delayMs: number,
  ): Promise<Job<WorkflowStepJobData>> {
    return workflowQueue.add(
      'delay-end',
      {executionId, stepId, stepExecutionId, type: 'delay-end'},
      {
        delay: delayMs,
        jobId: `workflow-delay-end-${stepExecutionId}`,
      },
    );
  }

  /**
   * Queue a timeout handler for WAIT_FOR_EVENT steps
   */
  public static async queueWorkflowTimeout(
    executionId: string,
    stepId: string,
    stepExecutionId: string,
    timeoutMs: number,
  ): Promise<Job<WorkflowStepJobData>> {
    return workflowQueue.add(
      'timeout',
      {executionId, stepId, stepExecutionId, type: 'timeout'},
      {
        delay: timeoutMs,
        jobId: `workflow-timeout-${stepExecutionId}`,
      },
    );
  }

  public static async cancelWorkflowTimeout(stepExecutionId: string): Promise<void> {
    const jobId = `workflow-timeout-${stepExecutionId}`;
    const job = await workflowQueue.getJob(jobId);

    if (job) {
      await job.remove();
      signale.info(`[QUEUE] Cancelled timeout job ${jobId}`);
    }
  }

  public static async scheduleCampaign(campaignId: string, scheduledFor: Date): Promise<Job<ScheduledCampaignJobData>> {
    const delay = scheduledFor.getTime() - Date.now();

    // The id is fixed so `cancelScheduledCampaign` can find the job. A finished job kept under
    // it (an earlier schedule of this campaign that ran) would make `add` a silent no-op.
    const previous = await scheduledQueue.getJob(`scheduled-campaign-${campaignId}`);
    if (previous && ((await previous.isCompleted()) || (await previous.isFailed()))) {
      await previous.remove();
    }

    return scheduledQueue.add(
      'send-scheduled-campaign',
      {campaignId},
      {
        delay: Math.max(0, delay),
        jobId: `scheduled-campaign-${campaignId}`,
      },
    );
  }

  public static async cancelScheduledCampaign(campaignId: string): Promise<void> {
    const jobId = `scheduled-campaign-${campaignId}`;
    const job = await scheduledQueue.getJob(jobId);

    if (job) {
      await job.remove();
    }
  }

  /**
   * Queue the cleanup that returns a cancelled campaign to draft.
   *
   * The job id is derived from the campaign so that re-running `cancel` on a campaign
   * whose cleanup died mid-way -- the repair path -- re-uses the existing job instead
   * of starting a second one racing it over the same rows.
   */
  public static async queueCampaignCancelCleanup(
    campaignId: string,
    projectId: string,
    cancelledAt: Date,
  ): Promise<void> {
    await campaignCancelCleanupQueue.add(
      'cleanup',
      {campaignId, projectId, cancelledAt: cancelledAt.toISOString()},
      {jobId: `campaign-cancel-cleanup-${campaignId}`},
    );
  }

  public static async queueImport(
    projectId: string,
    csvData: string,
    filename: string,
  ): Promise<Job<ContactImportJobData>> {
    return importQueue.add(
      'import-contacts',
      {projectId, csvData, filename},
      {
        jobId: `import-${projectId}-${Date.now()}`,
      },
    );
  }

  /** Null when the job does not exist or belongs to another project */
  public static getImportJobStatus(jobId: string, projectId: string) {
    return ownedJobStatus<ContactImportResult>(importQueue, jobId, projectId);
  }

  public static async queueMeterEvent(
    customerId: string,
    value: number,
    idempotencyKey?: string,
  ): Promise<Job<MeterEventJobData>> {
    return meterQueue.add(
      'record-meter-event',
      {customerId, value, idempotencyKey},
      {
        jobId: idempotencyKey ? `meter-${idempotencyKey}` : undefined,
      },
    );
  }

  /**
   * Queue an off-session card verification charge, at activation or after a card change.
   *
   * jobId is derived from the attempt key so a redelivered webhook cannot enqueue a second
   * charge, backing up the Stripe-side idempotency key in the processor.
   */
  public static async queueCardVerification(
    data: CardVerificationJobData,
    jobId?: string,
  ): Promise<Job<CardVerificationJobData>> {
    return cardVerificationQueue.add('verify-card', data, {
      jobId: jobId ?? `card-verification-${data.attemptKey}`,
    });
  }

  public static async queueBulkContactAction(
    projectId: string,
    selector: BulkContactActionSelector,
    operation: 'subscribe' | 'unsubscribe' | 'delete',
  ): Promise<Job<BulkContactActionJobData>> {
    return bulkContactQueue.add(
      'bulk-contact-action',
      {projectId, operation, selector},
      {
        jobId: `bulk-${operation}-${projectId}-${Date.now()}`,
      },
    );
  }

  /** Null when the job does not exist or belongs to another project */
  public static getBulkActionJobStatus(jobId: string, projectId: string) {
    return ownedJobStatus<BulkContactActionResult>(bulkContactQueue, jobId, projectId);
  }
}
