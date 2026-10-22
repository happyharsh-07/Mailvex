import { isPermanentError } from '../../infra/ses/client.js';
import { metrics } from '../../observability/metrics.js';
import { decodeMessageJson, getDeliveryAttempt } from '../../queue/consumers/registry.js';
import { Renderer } from './renderer.js';

export const SUBJECT_SEND = 'email.send.transactional';
export const SUBJECT_EVENTS = 'email.delivery.events';
export const SUBJECT_DLQ = 'email.send.dlq';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const RETRY_DELAYS_MS = [
  1 * MINUTE_MS,
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
  2 * HOUR_MS,
];

export const MAX_ATTEMPTS = 6;

export const STATUS_SENT = 'sent';
export const STATUS_FAILED = 'failed';
export const STATUS_BOUNCED = 'bounced';

export const RATE_LIMIT_WAIT_BUDGET_MS = 5000;

export function nextDelay(attempt) {
  let idx = attempt - 1;
  if (idx < 0) idx = 0;
  if (idx >= RETRY_DELAYS_MS.length) return RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
  return RETRY_DELAYS_MS[idx];
}

export function validatePayload(p) {
  if (!p || typeof p !== 'object') {
    throw new Error('nil payload');
  }
  if (!p.sendId || !p.workspaceId || !p.jobId) {
    throw new Error('missing required ids (sendId/workspaceId/jobId)');
  }
  if (!Array.isArray(p.to) || p.to.length === 0) {
    throw new Error('missing recipients');
  }
  for (let i = 0; i < p.to.length; i += 1) {
    if (!p.to[i]?.email) {
      throw new Error(`recipient ${i} has empty email`);
    }
  }
  if (!p.from?.email) {
    throw new Error('from.email is empty');
  }
  if (!p.subject) {
    throw new Error('subject is empty');
  }
  if (!p.html && !p.text) {
    throw new Error('html and text are both empty');
  }
  if (p.provider && p.provider !== 'ses') {
    throw new Error(`unsupported provider "${p.provider}"`);
  }
}

export class TransactionalEmailHandler {
  /**
   * @param {{ sendEmail: (in_: any) => Promise<{ messageId: string }> }} ses
   * @param {{
   *   getEmailSendStatus: (sendId: string, workspaceId: string) => Promise<string>,
   *   updateEmailSendSending: (sendId: string, workspaceId: string) => Promise<void>,
   *   updateEmailSendSent: (sendId: string, workspaceId: string, providerMessageId: string) => Promise<void>,
   *   updateEmailSendFailed: (sendId: string, workspaceId: string, reason: string) => Promise<void>,
   * }} db
   * @param {{ acquire: (ctx: any, key: string, maxWaitMs: number) => Promise<number> }} limiter
   * @param {{ publish: (subject: string, payload: unknown, msgId?: string) => Promise<void> }} pub
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(ses, db, limiter, pub, logger) {
    this.ses = ses;
    this.db = db;
    this.limiter = limiter;
    this.pub = pub;
    this.renderer = new Renderer();
    this.classifier = isPermanentError;
    this.logger = logger;
  }

  setClassifier(classifier) {
    this.classifier = classifier;
  }

  async handle(ctx, msg) {
    metrics.emailsProcessed.inc();

    let payload;
    try {
      payload = decodeMessageJson(msg);
    } catch (err) {
      this.logger.error('malformed payload, terminating', { error: err });
      await msg.term();
      return;
    }

    try {
      validatePayload(payload);
    } catch (err) {
      this.logger.error('invalid payload, terminating', {
        error: err,
        send_id: payload?.sendId,
      });
      await msg.term();
      return;
    }

    const attempt = getDeliveryAttempt(msg);
    const log = this.logger.with({
      send_id: payload.sendId,
      workspace_id: payload.workspaceId,
      job_id: payload.jobId,
      attempt,
    });
    log.info('consume');

    // Idempotency: don't re-send terminal sends.
    let status;
    try {
      status = await this.db.getEmailSendStatus(payload.sendId, payload.workspaceId);
    } catch (err) {
      log.error('idempotency check failed', { error: err });
      await msg.nak();
      return;
    }
    if (status === STATUS_SENT || status === STATUS_BOUNCED) {
      log.info('duplicate delivery, skipping', { status });
      await msg.ack();
      return;
    }

    // Rate limit (per-workspace token bucket).
    const rlKey = `ratelimit:ses:${payload.workspaceId}`;
    try {
      const waitedMs = await this.limiter.acquire(ctx, rlKey, RATE_LIMIT_WAIT_BUDGET_MS);
      if (waitedMs > 0) {
        metrics.rateLimitWaits.inc();
        log.debug('rate limit wait', { waited_ms: waitedMs });
      }
    } catch (err) {
      metrics.rateLimitWaits.inc();
      log.warn('rate limit denied, requeueing', { error: err });
      await msg.nak();
      return;
    }

    // Transition to sending.
    try {
      await this.db.updateEmailSendSending(payload.sendId, payload.workspaceId);
    } catch (err) {
      log.error('update sending failed', { error: err });
      await msg.nak();
      return;
    }
    log.info('send start');

    // Render.
    let rendered;
    try {
      rendered = this.renderer.render(payload);
    } catch (err) {
      log.error('render failed, terminating', { error: err });
      await this.markFailedAndPublishEvent(payload, `render: ${err.message}`, log);
      metrics.emailsFailed.inc();
      await msg.term();
      return;
    }

    // Send via SES.
    const sendIn = {
      from: payload.from.email,
      fromName: payload.from.name,
      to: payload.to.map((a) => a.email),
      subject: rendered.subject,
      htmlBody: rendered.html,
      textBody: rendered.text,
      tags: payload.tags,
      ...(payload.replyTo ? { replyTo: [payload.replyTo] } : {}),
    };

    let out;
    try {
      out = await this.ses.sendEmail(sendIn);
    } catch (sendErr) {
      metrics.emailSESFailures.inc();

      if (this.classifier(sendErr)) {
        log.error('send failed (permanent)', { error: sendErr });
        await this.markFailedAndPublishEvent(payload, sendErr.message, log);
        metrics.emailsFailed.inc();
        await msg.ack(); // do not retry
        return;
      }

      // Transient error.
      log.warn('send failed (transient)', { error: sendErr });
      if (attempt >= MAX_ATTEMPTS) {
        log.error('max attempts reached, routing to DLQ');
        await this.publishDLQ(payload, sendErr.message, attempt, log);
        await this.markFailedAndPublishEvent(payload, `max retries: ${sendErr.message}`, log);
        metrics.emailsFailed.inc();
        metrics.dlqEvents.inc();
        await msg.term();
        return;
      }

      metrics.emailRetries.inc();
      log.info('retry scheduled', { next_delay_ms: nextDelay(attempt) });
      await msg.nak();
      return;
    }

    // Success.
    try {
      await this.db.updateEmailSendSent(payload.sendId, payload.workspaceId, out.messageId);
    } catch (err) {
      log.error('update sent failed but SES accepted; acking to prevent duplicate send', {
        error: err,
        provider_message_id: out.messageId,
      });
    }

    try {
      await this.publishDeliveryEvent(payload, out.messageId, STATUS_SENT, '');
    } catch (err) {
      log.warn('publish delivery event failed', { error: err });
    }

    metrics.emailsSent.inc();
    log.info('send success', { provider_message_id: out.messageId });
    await msg.ack();
  }

  async markFailedAndPublishEvent(payload, reason, log) {
    try {
      await this.db.updateEmailSendFailed(payload.sendId, payload.workspaceId, reason);
    } catch (err) {
      log.error('update failed db', { error: err });
    }
    try {
      await this.publishDeliveryEvent(payload, '', STATUS_FAILED, reason);
    } catch (err) {
      log.warn('publish failure event failed', { error: err });
    }
  }

  async publishDeliveryEvent(payload, providerMessageId, status, reason) {
    const evt = {
      workspaceId: payload.workspaceId,
      sendId: payload.sendId,
      ...(providerMessageId ? { providerMessageId } : {}),
      status,
      ...(reason ? { reason } : {}),
      timestamp: new Date().toISOString(),
    };
    const msgId = `delivery-${payload.sendId}-${status}`;
    await this.pub.publish(SUBJECT_EVENTS, evt, msgId);
  }

  async publishDLQ(payload, reason, attempt, log) {
    const dlq = {
      payload,
      reason,
      attempts: attempt,
      timestamp: new Date().toISOString(),
    };
    const msgId = `dlq-${payload.sendId}`;
    try {
      await this.pub.publish(SUBJECT_DLQ, dlq, msgId);
      log.warn('DLQ event published', { subject: SUBJECT_DLQ });
    } catch (err) {
      log.error('DLQ publish failed', { error: err });
    }
  }
}
