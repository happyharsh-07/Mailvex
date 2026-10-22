import { setTimeout as delay } from 'node:timers/promises';
import { metrics } from '../../observability/metrics.js';

export const SWEEP_BATCH = 1000;

export class DataCleanupScheduler {
  /**
   * @param {{
   *   deleteOldAuditLogs: (retainForMs: number, limit: number) => Promise<number>,
   *   deleteOldEvents: (retainForMs: number, limit: number) => Promise<number>,
   * }} db
   * @param {number} intervalMs
   * @param {number} retainForMs
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(db, intervalMs, retainForMs, logger) {
    this.db = db;
    this.intervalMs = intervalMs;
    this.retainForMs = retainForMs;
    this.logger = logger;
  }

  /**
   * Runs the periodic TTL cleanup loop until signal is aborted.
   * @param {AbortSignal} signal
   */
  async run(signal) {
    this.logger.info('cleanup scheduler started', {
      interval_ms: this.intervalMs,
      retain_for_ms: this.retainForMs,
    });
    while (!signal.aborted) {
      try {
        await delay(this.intervalMs, undefined, { signal });
      } catch {
        break;
      }
      if (signal.aborted) break;
      await this.sweep(signal);
    }
    this.logger.info('cleanup scheduler stopped');
  }

  async sweep(signal) {
    await this.sweepAuditLogs(signal);
    await this.sweepEvents(signal);
  }

  async sweepAuditLogs(signal) {
    let total = 0;
    while (!signal?.aborted) {
      let n;
      try {
        n = await this.db.deleteOldAuditLogs(this.retainForMs, SWEEP_BATCH);
      } catch (err) {
        this.logger.error('cleanup: delete audit_logs failed', { error: err });
        return;
      }
      total += n;
      if (n < SWEEP_BATCH) break;
      try {
        await delay(100, undefined, { signal });
      } catch {
        return;
      }
    }
    if (total > 0) {
      metrics.auditLogsDeleted.inc(total);
      this.logger.info('cleanup: audit_logs swept', { deleted: total });
    }
  }

  async sweepEvents(signal) {
    let total = 0;
    while (!signal?.aborted) {
      let n;
      try {
        n = await this.db.deleteOldEvents(this.retainForMs, SWEEP_BATCH);
      } catch (err) {
        this.logger.error('cleanup: delete events_raw failed', { error: err });
        return;
      }
      total += n;
      if (n < SWEEP_BATCH) break;
      try {
        await delay(100, undefined, { signal });
      } catch {
        return;
      }
    }
    if (total > 0) {
      metrics.eventsRawDeleted.inc(total);
      this.logger.info('cleanup: events_raw swept (cascades to events_enriched)', { deleted: total });
    }
  }
}
