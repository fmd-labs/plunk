/**
 * The worker process: consumes every queue and registers the recurring jobs.
 * Run separately from the API in production: node dist/jobs/worker.js
 */

import {createServer} from 'node:http';

import type {Worker} from 'bullmq';
import signale from 'signale';

import {prisma} from '../database/prisma.js';

import {apiKeyExpiryJob} from './api-key-expiry-processor.js';
import {apiRequestCleanupJob} from './api-request-cleanup-processor.js';
import {buildBackgroundIndexes} from './background-index-builder.js';
import {bulkContactJob} from './bulk-contact-processor.js';
import {campaignCancelCleanupJob} from './campaign-cancel-cleanup-processor.js';
import {campaignJob} from './campaign-processor.js';
import {campaignStatsSweepJob} from './campaign-stats-sweep-processor.js';
import {cardVerificationJob} from './card-verification-processor.js';
import {cardVerificationSweepJob} from './card-verification-sweep-processor.js';
import {contactFieldsJob} from './contact-fields-processor.js';
import {domainVerificationJob} from './domain-verification.js';
import {emailBodyCleanupJob} from './email-body-cleanup-processor.js';
import {emailStallSweepJob} from './email-stall-sweep-processor.js';
import {emailJob} from './email-processor.js';
import {idempotencyKeyCleanupJob} from './idempotency-key-cleanup-processor.js';
import {importJob} from './import-processor.js';
import {type AnyJobDefinition, registerSchedule, startWorker} from './job.js';
import {meterJob} from './meter-processor.js';
import {scheduledEmailSweepJob} from './scheduled-email-sweep-processor.js';
import {scheduledCampaignJob} from './scheduled-processor.js';
import {segmentCountJob} from './segment-count-processor.js';
import {snoozeSweepJob} from './snooze-sweep-processor.js';
import {workflowJob} from './workflow-processor-queue.js';

const jobs: AnyJobDefinition[] = [
  emailJob,
  emailStallSweepJob,
  campaignJob,
  campaignCancelCleanupJob,
  campaignStatsSweepJob,
  scheduledCampaignJob,
  scheduledEmailSweepJob,
  workflowJob,
  importJob,
  bulkContactJob,
  contactFieldsJob,
  snoozeSweepJob,
  segmentCountJob,
  domainVerificationJob,
  meterJob,
  cardVerificationJob,
  cardVerificationSweepJob,
  apiKeyExpiryJob,
  apiRequestCleanupJob,
  idempotencyKeyCleanupJob,
  emailBodyCleanupJob,
];

const workers: Worker[] = [];
const rolling = process.env.PLUNK_ROLLING === 'true';
let stopping = false;

async function start() {
  // The fork release smoke test counts both starts and successful initializations.
  signale.info('[WORKER] Starting queue workers');
  for (const job of jobs) {
    workers.push(await startWorker(job));
  }
  signale.success(`[WORKER] All workers started successfully (${workers.length})`);

  // Each schedule on its own, so one failure cannot leave the others unregistered
  let schedulesReady = true;
  for (const job of jobs.filter(j => j.schedule)) {
    try {
      await registerSchedule(job);
      signale.info(`[WORKER] Scheduled ${job.queue.name} (${job.schedule})`);
    } catch (error) {
      schedulesReady = false;
      signale.error(`[WORKER] Failed to schedule ${job.queue.name}:`, error);
    }
  }

  // The rolling image probes this loopback port. A missing schedule or
  // disconnected consumer must not qualify a replacement for handoff.
  if (rolling) {
    if (!schedulesReady) {
      // Let PM2 restart and retry registration after closing active jobs.
      await stop(1);
      return;
    }
    await Promise.all(workers.map(worker => worker.waitUntilReady()));
    let pending = false;
    createServer(async (_, response) => {
      // Avoid building a backlog of probes during a database or Redis outage.
      if (pending || stopping) {
        response.writeHead(503).end();
        return;
      }
      pending = true;
      try {
        await prisma.$queryRaw`SELECT 1`;
        await (await emailJob.queue.client).ping();
        response.writeHead(!stopping && workers.every(worker => worker.isRunning()) ? 200 : 503).end();
      } catch {
        response.writeHead(503).end();
      } finally {
        pending = false;
      }
    }).listen(8083, '127.0.0.1');
  }

  // Not awaited: index builds can take a long time and must not hold up job processing
  void buildBackgroundIndexes();
}

async function stop(exitCode: number) {
  if (stopping) return;
  stopping = true;
  const results = await Promise.allSettled(workers.map(worker => worker.close()));
  if (results.some(result => result.status === 'rejected')) {
    signale.error('[WORKER] Failed to stop all workers cleanly');
    process.exit(1);
  }
  signale.info('[WORKER] All workers stopped');
  process.exit(exitCode);
}

process.on('SIGINT', () => void stop(0));
process.on('SIGTERM', () => void stop(0));

// A crash exits non-zero so the supervisor restarts the process instead of treating it as a stop
process.on('uncaughtException', error => {
  signale.error('[WORKER] Uncaught exception:', error);
  void stop(1);
});
process.on('unhandledRejection', reason => {
  signale.error('[WORKER] Unhandled rejection:', reason);
  void stop(1);
});

start().catch(error => {
  signale.error('[WORKER] Failed to start workers:', error);
  void stop(1);
});
