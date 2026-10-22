import { VerificationStatus } from '../../infra/ses/client.js';
import { metrics } from '../../observability/metrics.js';
import { decodeMessageJson, getDeliveryAttempt } from '../../queue/consumers/registry.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const RETRY_DELAYS_MS = [
  5 * MINUTE_MS,
  10 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
  1 * HOUR_MS,
  2 * HOUR_MS,
  6 * HOUR_MS,
  12 * HOUR_MS,
  24 * HOUR_MS,
];

export const POLL_INTERVAL_MS = 30 * 1000;
export const REMINDER_AFTER_ATTEMPT = 3;

export const SUBJECT_DOMAIN_VERIFIED = 'domain.verified.v1';
export const SUBJECT_DOMAIN_REMINDER = 'domain.verification.reminder.v1';

export class DomainVerifyHandler {
  /**
   * @param {{ checkDomainVerification: (domain: string) => Promise<string> }} ses
   * @param {{
   *   getDomainStatus: (domainId: string, workspaceId: string) => Promise<string>,
   *   updateDomainVerified: (domainId: string, workspaceId: string) => Promise<void>,
   *   updateDomainPending: (domainId: string, workspaceId: string, attempts: number) => Promise<void>,
   *   updateDomainFailed: (domainId: string, workspaceId: string, attempts: number) => Promise<void>,
   * }} db
   * @param {{ publish: (subject: string, payload: unknown, msgId?: string) => Promise<void> }} publisher
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(ses, db, publisher, logger) {
    this.ses = ses;
    this.db = db;
    this.publisher = publisher;
    this.logger = logger;
  }

  nextDelay(attempt) {
    let idx = attempt - 1;
    if (idx < 0) idx = 0;
    if (idx >= RETRY_DELAYS_MS.length) idx = RETRY_DELAYS_MS.length - 1;
    return RETRY_DELAYS_MS[idx];
  }

  async handle(_ctx, msg) {
    let payload;
    try {
      payload = decodeMessageJson(msg);
    } catch (err) {
      this.logger.error('malformed payload, terminating', { error: err });
      await msg.term();
      return;
    }

    if (!payload?.domainId || !payload?.workspaceId || !payload?.domain) {
      this.logger.error('payload missing required fields, terminating', { payload });
      await msg.term();
      return;
    }

    const attempt = getDeliveryAttempt(msg);
    const log = this.logger.with({
      domain: payload.domain,
      domain_id: payload.domainId,
      workspace_id: payload.workspaceId,
      attempt,
    });

    // Guard: stop polling if the domain was deleted while queued.
    let dbStatus;
    try {
      dbStatus = await this.db.getDomainStatus(payload.domainId, payload.workspaceId);
    } catch (err) {
      log.error('db status check failed', { error: err });
      await msg.nak(POLL_INTERVAL_MS);
      return;
    }
    if (dbStatus === '' || dbStatus === 'deleting' || dbStatus === 'deleted') {
      log.info('domain deleted or not found, terminating poll', { db_status: dbStatus });
      await msg.term();
      return;
    }

    let status;
    try {
      status = await this.ses.checkDomainVerification(payload.domain);
    } catch (err) {
      metrics.sesAPIFailures.inc();
      log.error('ses api failure', { error: err });
      await msg.nak(POLL_INTERVAL_MS);
      return;
    }

    log.info('ses verification check', { status });

    if (status === VerificationStatus.Verified) {
      try {
        await this.db.updateDomainVerified(payload.domainId, payload.workspaceId);
      } catch (err) {
        log.error('db update verified failed', { error: err });
        await msg.nak(POLL_INTERVAL_MS);
        return;
      }
      metrics.verifySuccess.inc();
      log.info('domain verified');
      await this.publishEvent(SUBJECT_DOMAIN_VERIFIED, {
        domainId: payload.domainId,
        workspaceId: payload.workspaceId,
        domain: payload.domain,
      });
      await msg.ack();
      return;
    }

    if (status === VerificationStatus.Pending) {
      try {
        await this.db.updateDomainPending(payload.domainId, payload.workspaceId, attempt);
      } catch (err) {
        log.error('db update pending failed', { error: err });
        await msg.nak(POLL_INTERVAL_MS);
        return;
      }
      metrics.verifyRetries.inc();
      if (attempt === REMINDER_AFTER_ATTEMPT) {
        await this.publishEvent(SUBJECT_DOMAIN_REMINDER, {
          domainId: payload.domainId,
          workspaceId: payload.workspaceId,
          domain: payload.domain,
          attempt,
        });
      }
      const delayMs = this.nextDelay(attempt);
      log.info('domain still pending, retrying', { delay_ms: delayMs });
      await msg.nak(delayMs);
      return;
    }

    if (status === VerificationStatus.Failed) {
      try {
        await this.db.updateDomainFailed(payload.domainId, payload.workspaceId, attempt);
      } catch (err) {
        log.error('db update failed', { error: err });
        await msg.nak(POLL_INTERVAL_MS);
        return;
      }
      metrics.verifyFailure.inc();
      log.warn('domain verification failed at SES');
      await msg.ack();
    }
  }

  async publishEvent(subject, payload) {
    try {
      await this.publisher.publish(subject, payload, '');
    } catch (err) {
      this.logger.warn('event publish failed', { subject, error: err });
    }
  }
}
