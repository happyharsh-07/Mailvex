import { randomUUID } from 'node:crypto';
import { ErrLockNotAcquired } from '../../infra/redis/client.js';
import { metrics } from '../../observability/metrics.js';
import { decodeMessageJson, getDeliveryAttempt } from '../../queue/consumers/registry.js';
import { Evaluator, parseFilterTree } from './evaluator.js';

export const SUBJECT_SEGMENT_REFRESH = 'segment.refresh';
export const LOCK_TTL_MS = 10 * 60 * 1000;
export const EVAL_PAGE_SIZE = 500;

const MINUTE_MS = 60 * 1000;

export const RETRY_DELAYS_MS = [
  1 * MINUTE_MS,
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
];

export const MAX_ATTEMPTS = 5;

/**
 * Returns keys in Set a that are not in Set b.
 * @param {Set<string>} a
 * @param {Set<string>} b
 * @returns {string[]}
 */
export function diffSets(a, b) {
  const out = [];
  for (const k of a) {
    if (!b.has(k)) {
      out.push(k);
    }
  }
  return out;
}

export class SegmentRefreshHandler {
  constructor(db, locker, maxRetries, logger) {
    this.db = db;
    this.locker = locker;
    this.evaluator = new Evaluator(db);
    this.maxRetries = maxRetries;
    this.logger = logger;
  }

  async handle(ctx, msg) {
    metrics.refreshJobs.inc();

    let payload;
    try {
      payload = decodeMessageJson(msg);
    } catch (err) {
      this.logger.error('malformed segment payload, terminating', { error: err });
      await msg.term();
      return;
    }

    if (!payload?.workspaceId || !payload?.segmentId) {
      this.logger.error('invalid segment payload, terminating', { payload });
      await msg.term();
      return;
    }

    const attempt = getDeliveryAttempt(msg);
    const log = this.logger.with({
      segment_id: payload.segmentId,
      workspace_id: payload.workspaceId,
      attempt,
    });
    log.info('refresh received');

    const lockKey = `segment:${payload.segmentId}:refresh`;
    const lockVal = randomUUID();
    try {
      await this.locker.acquireLock(lockKey, lockVal, LOCK_TTL_MS);
    } catch (err) {
      if (err === ErrLockNotAcquired) {
        log.info('segment refresh already in progress, skipping');
        await msg.ack();
        return;
      }
      log.error('acquire lock failed', { error: err });
      await this.nak(msg, attempt, err.message, log);
      return;
    }

    try {
      let seg;
      try {
        seg = await this.db.getSegment(payload.segmentId, payload.workspaceId);
      } catch (err) {
        log.error('load segment failed', { error: err });
        await this.nak(msg, attempt, err.message, log);
        return;
      }

      if (!seg) {
        log.warn('segment not found, terminating');
        await msg.term();
        return;
      }
      log.info('segment loaded', { name: seg.name });

      let tree;
      try {
        tree = parseFilterTree(seg.filterTree);
      } catch (err) {
        log.error('parse filter tree failed, terminating', { error: err });
        await this.db.updateSegmentStatus(payload.segmentId, payload.workspaceId, 'failed').catch(() => {});
        await msg.term();
        return;
      }

      try {
        await this.db.updateSegmentStatus(payload.segmentId, payload.workspaceId, 'processing');
      } catch (err) {
        log.error('update status processing failed', { error: err });
        await this.nak(msg, attempt, err.message, log);
        return;
      }

      const matched = new Set();
      try {
        await this.db.streamContactsForEval(payload.workspaceId, EVAL_PAGE_SIZE, async (page) => {
          for (const ct of page) {
            if (ctx?.signal?.aborted) {
              throw ctx.signal.reason ?? new Error('context aborted');
            }
            let ok;
            try {
              ok = await this.evaluator.matches(payload.workspaceId, ct, tree);
            } catch (err) {
              throw new Error(`evaluate contact ${ct.id}: ${err.message}`, { cause: err });
            }
            if (ok) {
              matched.add(ct.id);
            }
          }
        });
      } catch (evalErr) {
        log.error('filter evaluation failed', { error: evalErr });
        await this.db.updateSegmentStatus(payload.segmentId, payload.workspaceId, 'failed').catch(() => {});
        await this.nak(msg, attempt, evalErr.message, log);
        return;
      }

      log.info('contacts matched', { count: matched.size });
      metrics.contactsMatched.inc(matched.size);

      let current;
      try {
        current = await this.db.getCurrentMemberIds(payload.segmentId, payload.workspaceId);
      } catch (err) {
        log.error('get current members failed', { error: err });
        await this.nak(msg, attempt, err.message, log);
        return;
      }

      const toAdd = diffSets(matched, current);
      const toRemove = diffSets(current, matched);

      try {
        await this.db.insertSegmentMembers(payload.segmentId, payload.workspaceId, toAdd);
      } catch (err) {
        log.error('insert members failed', { error: err });
        await this.nak(msg, attempt, err.message, log);
        return;
      }

      try {
        await this.db.deleteSegmentMembers(payload.segmentId, payload.workspaceId, toRemove);
      } catch (err) {
        log.error('delete members failed', { error: err });
        await this.nak(msg, attempt, err.message, log);
        return;
      }

      metrics.membershipInserts.inc(toAdd.length);
      metrics.membershipRemovals.inc(toRemove.length);

      const finalCount = current.size + toAdd.length - toRemove.length;
      try {
        await this.db.updateSegmentReady(payload.segmentId, payload.workspaceId, finalCount);
      } catch (err) {
        log.error('update segment ready failed', { error: err });
        await this.nak(msg, attempt, err.message, log);
        return;
      }

      log.info('memberships updated', {
        added: toAdd.length,
        removed: toRemove.length,
        total: finalCount,
      });
      await msg.ack();
    } finally {
      try {
        await this.locker.releaseLock(lockKey, lockVal);
      } catch (err) {
        log.warn('release lock failed', { error: err });
      }
    }
  }

  async nak(msg, attempt, reason, log) {
    if (attempt >= this.maxRetries) {
      log.error('max retries reached', { reason });
      metrics.refreshFailures.inc();
      await msg.term();
      return;
    }
    metrics.refreshRetries.inc();
    log.warn('retry scheduled', { reason });
    await msg.nak();
  }
}
