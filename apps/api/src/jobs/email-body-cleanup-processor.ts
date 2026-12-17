/**
 * Blanks the rendered HTML body and drops the attachments (base64 file contents, often
 * megabytes per row) of emails past the retention window. The row is kept so delivery
 * history, event counts and analytics stay intact; only the two largest columns are
 * dropped. Received email also keeps a copy of its body in the data of its
 * `email.received` event, which is cleared on the same schedule.
 *
 * The default is 90 days. Self-hosters can change it or turn cleanup off with 0.
 */

import signale from 'signale';

import {prisma} from '../database/prisma.js';

import {inBatches} from './batches.js';
import {defineJob} from './job.js';
import {emailBodyCleanupQueue} from './queues.js';

import {EMAIL_BODY_RETENTION_DAYS} from '../app/constants.js';
const BATCH_SIZE = 1000; // Update in batches to avoid long-held row locks

export async function clearExpiredEmailBodies(
  retentionDays = EMAIL_BODY_RETENTION_DAYS,
): Promise<{cleared: number; clearedInbound: number}> {
  if (!retentionDays) return {cleared: 0, clearedInbound: 0};
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

  // updateMany has no LIMIT, so bound each statement with a subselect. The
  // `body <> '' OR attachments IS NOT NULL` predicate keeps already-cleared rows
  // out of every later batch and is served by the partial index
  // emails_createdAt_purgeable_idx (background-index-builder); keep the two identical
  // or the index goes unused.
  const cleared = await inBatches(
    BATCH_SIZE,
    () => prisma.$executeRaw`
      UPDATE "emails"
      SET "body" = '', "attachments" = NULL
      WHERE "id" IN (
        SELECT "id" FROM "emails"
        WHERE "createdAt" < ${cutoffDate}
          AND ("body" <> '' OR "attachments" IS NOT NULL)
          -- Pending mail needs its body and attachments even past the retention limit.
          AND "status" NOT IN ('PENDING','SENDING','SCHEDULED')
        ORDER BY "createdAt"
        LIMIT ${BATCH_SIZE}
      )
    `,
    {onBatch: total => signale.info(`[EMAIL-BODY-CLEANUP] Cleared ${total} emails so far, continuing...`)},
  );

  // Same shape for the body copy in email.received events. The predicate is served by
  // the partial index events_createdAt_inbound_body_idx (background-index-builder);
  // keep the two identical or every run walks all old events.
  const clearedInbound = await inBatches(
    BATCH_SIZE,
    () => prisma.$executeRaw`
      UPDATE "events"
      SET "data" = "data" - 'body'
      WHERE "id" IN (
        SELECT "id" FROM "events"
        WHERE "createdAt" < ${cutoffDate}
          AND "name" = 'email.received' AND ("data" -> 'body') IS NOT NULL
        ORDER BY "createdAt"
        LIMIT ${BATCH_SIZE}
      )
    `,
    {
      onBatch: total =>
        signale.info(`[EMAIL-BODY-CLEANUP] Cleared ${total} received email events so far, continuing...`),
    },
  );

  return {cleared, clearedInbound};
}

export const emailBodyCleanupJob = defineJob({
  queue: emailBodyCleanupQueue,
  process: () => clearExpiredEmailBodies(),
  settings: {concurrency: 1},
  // Daily at 4 AM, offset from the API request cleanup so the two don't overlap
  schedule: '0 4 * * *',
});
