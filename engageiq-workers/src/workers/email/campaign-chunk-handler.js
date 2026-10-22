import { isPermanentError } from '../../infra/ses/client.js';
import { metrics } from '../../observability/metrics.js';
import { decodeMessageJson, getDeliveryAttempt } from '../../queue/consumers/registry.js';
import {
  MAX_ATTEMPTS,
  RATE_LIMIT_WAIT_BUDGET_MS,
  STATUS_FAILED,
  STATUS_SENT,
  SUBJECT_EVENTS,
} from './handler.js';
import { SUBJECT_CAMPAIGN_DLQ } from './batcher.js';
import { Renderer } from './renderer.js';

export const RECIPIENT_STATUS_QUEUED = 'queued';
export const RECIPIENT_STATUS_SENDING = 'sending';
export const RECIPIENT_STATUS_SENT = 'sent';
export const RECIPIENT_STATUS_FAILED = 'failed';
export const RECIPIENT_STATUS_BOUNCED = 'bounced';

export function validateCampaignChunk(p) {
  if (!p || typeof p !== 'object') {
    throw new Error('nil payload');
  }
  if (!p.campaignId || !p.workspaceId || !p.chunkId) {
    throw new Error('missing required ids (campaignId/workspaceId/chunkId)');
  }
  if (!Array.isArray(p.recipients) || p.recipients.length === 0) {
    throw new Error('chunk has no recipients');
  }
  if (!p.sender?.email) {
    throw new Error('sender.email is empty');
  }
  if (!p.subject) {
    throw new Error('subject is empty');
  }
  if (!p.html && !p.text) {
    throw new Error('html and text are both empty');
  }
  for (let i = 0; i < p.recipients.length; i += 1) {
    const r = p.recipients[i];
    if (!r?.recipientId || !r?.email) {
      throw new Error(`recipient ${i} missing id or email`);
    }
  }
}

export class CampaignChunkHandler {
  /**
   * @param {{ sendEmail: (in_: any) => Promise<{ messageId: string }> }} ses
   * @param {{
   *   getCampaignRecipientStatus: (recipientId: string, workspaceId: string) => Promise<string>,
   *   markCampaignRecipientSending: (recipientId: string, workspaceId: string) => Promise<void>,
   *   markCampaignRecipientSent: (recipientId: string, workspaceId: string, providerMessageId: string) => Promise<void>,
   *   markCampaignRecipientFailed: (recipientId: string, workspaceId: string, reason: string) => Promise<void>,
   *   incrementCampaignCounts: (campaignId: string, workspaceId: string, sent: number, failed: number) => Promise<{
   *     sentCount: number, failedCount: number, totalRecipients: number
   *   }>,
   *   markCampaignComplete: (campaignId: string, workspaceId: string) => Promise<boolean>,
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
    let payload;
    try {
      payload = decodeMessageJson(msg);
    } catch (err) {
      this.logger.error('malformed chunk payload, terminating', { error: err });
      await msg.term();
      return;
    }

    try {
      validateCampaignChunk(payload);
    } catch (err) {
      this.logger.error('invalid chunk payload, terminating', {
        error: err,
        chunk_id: payload?.chunkId,
      });
      await msg.term();
      return;
    }

    const attempt = getDeliveryAttempt(msg);
    const log = this.logger.with({
      chunk_id: payload.chunkId,
      campaign_id: payload.campaignId,
      workspace_id: payload.workspaceId,
      recipients: payload.recipients.length,
      attempt,
    });
    log.info('chunk consume');

    let rendered;
    try {
      rendered = this.renderer.render({
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
      });
    } catch (err) {
      log.error('render failed, terminating chunk', { error: err });
      await this.failAllRecipients(payload, `render: ${err.message}`, log);
      await msg.term();
      return;
    }

    let sent = 0;
    let permanentFailed = 0;
    let transientReason = '';
    const transientRecipients = [];

    for (const r of payload.recipients) {
      if (ctx?.signal?.aborted) {
        transientRecipients.push(r);
        continue;
      }
      const outcome = await this.processRecipient(ctx, payload, r, rendered, log);
      if (outcome.kind === 'sent') {
        sent += 1;
      } else if (outcome.kind === 'permanent') {
        permanentFailed += 1;
      } else if (outcome.kind === 'transient') {
        transientReason = outcome.reason;
        transientRecipients.push(r);
      }
    }

    if (sent > 0 || permanentFailed > 0) {
      let progress;
      try {
        progress = await this.db.incrementCampaignCounts(
          payload.campaignId,
          payload.workspaceId,
          sent,
          permanentFailed,
        );
      } catch (err) {
        log.error('increment campaign counts failed', { error: err });
        await msg.nak();
        return;
      }

      if (progress.totalRecipients > 0 && progress.sentCount + progress.failedCount >= progress.totalRecipients) {
        try {
          const done = await this.db.markCampaignComplete(payload.campaignId, payload.workspaceId);
          if (done) {
            metrics.campaignsCompleted.inc();
            log.info('campaign completed', {
              sent_count: progress.sentCount,
              failed_count: progress.failedCount,
            });
          }
        } catch (err) {
          log.warn('mark campaign complete failed', { error: err });
        }
      }
    }

    if (transientRecipients.length > 0) {
      if (attempt >= MAX_ATTEMPTS) {
        log.error('chunk max attempts reached, routing to DLQ', {
          transient_remaining: transientRecipients.length,
        });
        let finalFailed = 0;
        for (const r of transientRecipients) {
          try {
            await this.db.markCampaignRecipientFailed(
              r.recipientId,
              payload.workspaceId,
              `max retries: ${transientReason}`,
            );
          } catch (err) {
            log.warn('mark recipient failed (DLQ)', { error: err });
            continue;
          }
          await this.publishDeliveryEvent(payload, r.email, '', STATUS_FAILED, transientReason, log);
          finalFailed += 1;
        }
        if (finalFailed > 0) {
          try {
            await this.db.incrementCampaignCounts(payload.campaignId, payload.workspaceId, 0, finalFailed);
          } catch (err) {
            log.warn('final increment failed', { error: err });
          }
          await this.db.markCampaignComplete(payload.campaignId, payload.workspaceId).catch(() => {});
        }
        await this.publishCampaignDLQ(payload, transientReason, attempt, log);
        metrics.campaignChunkDLQ.inc();
        await msg.term();
        return;
      }

      log.warn('chunk has transient failures, naking for retry', {
        transient: transientRecipients.length,
      });
      metrics.campaignChunkRetries.inc();
      await msg.nak();
      return;
    }

    log.info('chunk processed', {
      sent,
      permanent_failed: permanentFailed,
    });
    await msg.ack();
  }

  async processRecipient(ctx, chunk, r, rendered, log) {
    const rlog = log.with({
      recipient_id: r.recipientId,
      recipient_email: r.email,
    });

    let status;
    try {
      status = await this.db.getCampaignRecipientStatus(r.recipientId, chunk.workspaceId);
    } catch (err) {
      rlog.warn('recipient status check failed; treating as transient', { error: err });
      return { kind: 'transient', reason: err.message };
    }
    if (status === RECIPIENT_STATUS_SENT || status === RECIPIENT_STATUS_BOUNCED) {
      rlog.debug('recipient already terminal, skipping', { status });
      return { kind: 'duplicate', reason: '' };
    }

    try {
      await this.limiter.acquire(ctx, `ratelimit:ses:${chunk.workspaceId}`, RATE_LIMIT_WAIT_BUDGET_MS);
    } catch (err) {
      metrics.rateLimitWaits.inc();
      rlog.warn('rate limit denied; treating as transient', { error: err });
      return { kind: 'transient', reason: 'rate limit' };
    }

    try {
      await this.db.markCampaignRecipientSending(r.recipientId, chunk.workspaceId);
    } catch (err) {
      rlog.warn('mark sending failed; treating as transient', { error: err });
      return { kind: 'transient', reason: err.message };
    }

    let out;
    try {
      out = await this.ses.sendEmail({
        from: chunk.sender.email,
        fromName: chunk.sender.name,
        to: [r.email],
        ...(chunk.replyTo ? { replyTo: [chunk.replyTo] } : {}),
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        tags: { campaign_id: chunk.campaignId },
      });
    } catch (sendErr) {
      metrics.emailSESFailures.inc();
      if (this.classifier(sendErr)) {
        rlog.error('recipient send failed (permanent)', { error: sendErr });
        try {
          await this.db.markCampaignRecipientFailed(r.recipientId, chunk.workspaceId, sendErr.message);
        } catch (err) {
          rlog.warn('mark recipient failed', { error: err });
        }
        await this.publishDeliveryEvent(chunk, r.email, '', STATUS_FAILED, sendErr.message, rlog);
        metrics.campaignEmailsFailed.inc();
        return { kind: 'permanent', reason: '' };
      }
      rlog.warn('recipient send failed (transient)', { error: sendErr });
      return { kind: 'transient', reason: sendErr.message };
    }

    try {
      await this.db.markCampaignRecipientSent(r.recipientId, chunk.workspaceId, out.messageId);
    } catch (err) {
      rlog.error('mark recipient sent failed but SES accepted', {
        error: err,
        provider_message_id: out.messageId,
      });
    }
    await this.publishDeliveryEvent(chunk, r.email, out.messageId, STATUS_SENT, '', rlog);
    metrics.campaignEmailsSent.inc();
    return { kind: 'sent', reason: '' };
  }

  async failAllRecipients(chunk, reason, log) {
    let failed = 0;
    for (const r of chunk.recipients) {
      try {
        await this.db.markCampaignRecipientFailed(r.recipientId, chunk.workspaceId, reason);
      } catch (err) {
        log.warn('mark recipient failed', { error: err });
        continue;
      }
      await this.publishDeliveryEvent(chunk, r.email, '', STATUS_FAILED, reason, log);
      failed += 1;
    }
    if (failed > 0) {
      try {
        await this.db.incrementCampaignCounts(chunk.campaignId, chunk.workspaceId, 0, failed);
      } catch (err) {
        log.warn('increment failed counts', { error: err });
      }
      await this.db.markCampaignComplete(chunk.campaignId, chunk.workspaceId).catch(() => {});
    }
  }

  async publishDeliveryEvent(chunk, recipientEmail, providerMessageId, status, reason, log) {
    const evt = {
      workspaceId: chunk.workspaceId,
      campaignId: chunk.campaignId,
      recipientEmail,
      ...(providerMessageId ? { providerMessageId } : {}),
      status,
      ...(reason ? { reason } : {}),
      timestamp: new Date().toISOString(),
    };
    const msgId = `delivery-${chunk.campaignId}-${recipientEmail}-${status}`;
    try {
      await this.pub.publish(SUBJECT_EVENTS, evt, msgId);
    } catch (err) {
      log.warn('publish delivery event failed', { error: err });
    }
  }

  async publishCampaignDLQ(chunk, reason, attempt, log) {
    const dlq = {
      payload: chunk,
      reason,
      attempts: attempt,
      timestamp: new Date().toISOString(),
    };
    const msgId = `dlq-${chunk.chunkId}`;
    try {
      await this.pub.publish(SUBJECT_CAMPAIGN_DLQ, dlq, msgId);
      log.warn('campaign DLQ event published', { subject: SUBJECT_CAMPAIGN_DLQ });
    } catch (err) {
      log.error('campaign DLQ publish failed', { error: err });
    }
  }
}
