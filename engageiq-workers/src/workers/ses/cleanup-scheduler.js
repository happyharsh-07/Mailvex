import { setTimeout as delay } from 'node:timers/promises';

export const CLEANUP_BATCH = 50;
export const SUBJECT_DOMAIN_EXPIRED = 'domain.verification.expired.v1';

export class DomainCleanupScheduler {
  /**
   * @param {{
   *   getStaleVerifyingDomains: (staleDurationMs: number, limit: number) => Promise<Array<{
   *     id: string, workspaceId: string, domain: string, ownerEmail: string, ownerName: string
   *   }>>,
   *   markDomainExpired: (domainId: string, workspaceId: string) => Promise<void>,
   * }} db
   * @param {{ publish: (subject: string, payload: unknown, msgId?: string) => Promise<void> }} publisher
   * @param {number} intervalMs
   * @param {number} staleAfterMs
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(db, publisher, intervalMs, staleAfterMs, logger) {
    this.db = db;
    this.publisher = publisher;
    this.intervalMs = intervalMs;
    this.staleAfterMs = staleAfterMs;
    this.logger = logger;
  }

  async run(signal) {
    this.logger.info('domain cleanup scheduler started', {
      interval_ms: this.intervalMs,
      stale_after_ms: this.staleAfterMs,
    });
    while (!signal.aborted) {
      try {
        await delay(this.intervalMs, undefined, { signal });
      } catch {
        break;
      }
      if (signal.aborted) break;
      await this.sweep();
    }
    this.logger.info('domain cleanup scheduler stopped');
  }

  async sweep() {
    let domains;
    try {
      domains = await this.db.getStaleVerifyingDomains(this.staleAfterMs, CLEANUP_BATCH);
    } catch (err) {
      this.logger.error('domain cleanup: fetch stale domains failed', { error: err });
      return;
    }
    if (!domains || domains.length === 0) {
      return;
    }

    this.logger.info('domain cleanup: expiring stale domains', { count: domains.length });
    for (const d of domains) {
      try {
        await this.db.markDomainExpired(d.id, d.workspaceId);
      } catch (err) {
        this.logger.error('domain cleanup: mark expired failed', {
          domain_id: d.id,
          error: err,
        });
        continue;
      }

      try {
        await this.publisher.publish(
          SUBJECT_DOMAIN_EXPIRED,
          {
            domainId: d.id,
            workspaceId: d.workspaceId,
            domain: d.domain,
            ownerEmail: d.ownerEmail,
            ownerName: d.ownerName,
            expiredAt: new Date().toISOString(),
          },
          '',
        );
      } catch (err) {
        this.logger.warn('domain cleanup: publish expired event failed', {
          domain_id: d.id,
          error: err,
        });
      }

      this.logger.info('domain cleanup: expired', {
        domain: d.domain,
        workspace_id: d.workspaceId,
      });
    }
  }
}
