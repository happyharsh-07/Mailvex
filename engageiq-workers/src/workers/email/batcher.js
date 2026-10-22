import { metrics } from '../../observability/metrics.js';
import { decodeMessageJson, getDeliveryAttempt } from '../../queue/consumers/registry.js';

export const SUBJECT_CAMPAIGN_START = 'campaign.send.start';
export const SUBJECT_CAMPAIGN_CHUNK = 'campaign.send.chunk';
export const SUBJECT_CAMPAIGN_DLQ = 'campaign.send.dlq';

export const CAMPAIGN_STATUS_QUEUED = 'queued';
export const CAMPAIGN_STATUS_SENDING = 'sending';
export const CAMPAIGN_STATUS_COMPLETED = 'completed';
export const CAMPAIGN_STATUS_FAILED = 'failed';

export function validateCampaignStart(p) {
  if (!p || typeof p !== 'object') {
    throw new Error('nil payload');
  }
  if (!p.jobId || !p.workspaceId || !p.campaignId || !p.segmentId) {
    throw new Error('missing required ids');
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
}

export class Batcher {
  constructor(db, pub, chunkSize, logger) {
    this.db = db;
    this.pub = pub;
    this.chunkSize = chunkSize < 1 ? 500 : chunkSize;
    this.logger = logger;
  }

  async streamAndChunk(ctx, payload, log) {
    let totalRecipients = 0;
    let chunkIdx = 0;
    let afterId = '';

    while (true) {
      if (ctx?.signal?.aborted) {
        throw ctx.signal.reason ?? new Error('context aborted');
      }

      const contacts = await this.db.fetchSegmentContactsBatch(
        payload.workspaceId,
        payload.segmentId,
        afterId,
        this.chunkSize,
      );
      if (!contacts || contacts.length === 0) {
        break;
      }

      let recipients;
      try {
        recipients = await this.db.bulkInsertCampaignRecipients(
          payload.campaignId,
          payload.workspaceId,
          contacts,
        );
      } catch (err) {
        throw new Error(`insert recipients (chunk ${chunkIdx}): ${err.message}`, { cause: err });
      }
      metrics.campaignRecipientsResolved.inc(recipients.length);

      const chunk = {
        campaignId: payload.campaignId,
        workspaceId: payload.workspaceId,
        chunkId: `${payload.campaignId}-chunk-${chunkIdx}`,
        sender: payload.sender,
        ...(payload.replyTo ? { replyTo: payload.replyTo } : {}),
        subject: payload.subject,
        html: payload.html ?? '',
        text: payload.text ?? '',
        recipients: recipients.map((r) => ({
          recipientId: r.id,
          email: r.email,
          ...(r.name ? { name: r.name } : {}),
        })),
      };

      try {
        await this.pub.publish(SUBJECT_CAMPAIGN_CHUNK, chunk, chunk.chunkId);
      } catch (err) {
        throw new Error(`publish chunk ${chunkIdx}: ${err.message}`, { cause: err });
      }
      metrics.campaignChunksCreated.inc();

      log.info('chunk created', {
        chunk_idx: chunkIdx,
        chunk_id: chunk.chunkId,
        recipients: recipients.length,
      });

      afterId = contacts[contacts.length - 1].id;
      totalRecipients += recipients.length;
      chunkIdx += 1;

      if (contacts.length < this.chunkSize) {
        break;
      }
    }

    return { totalRecipients, chunksCreated: chunkIdx };
  }
}

export class CampaignStartHandler {
  constructor(db, pub, chunkSize, logger) {
    this.batcher = new Batcher(db, pub, chunkSize, logger);
    this.db = db;
    this.logger = logger;
  }

  async handle(ctx, msg) {
    metrics.campaignsProcessed.inc();

    let payload;
    try {
      payload = decodeMessageJson(msg);
    } catch (err) {
      this.logger.error('malformed campaign payload, terminating', { error: err });
      await msg.term();
      return;
    }

    try {
      validateCampaignStart(payload);
    } catch (err) {
      this.logger.error('invalid campaign payload, terminating', {
        error: err,
        campaign_id: payload?.campaignId,
      });
      await msg.term();
      return;
    }

    const attempt = getDeliveryAttempt(msg);
    const log = this.logger.with({
      campaign_id: payload.campaignId,
      workspace_id: payload.workspaceId,
      segment_id: payload.segmentId,
      job_id: payload.jobId,
      attempt,
    });
    log.info('campaign job received');

    let status;
    try {
      status = await this.db.getCampaignStatus(payload.campaignId, payload.workspaceId);
    } catch (err) {
      log.error('get campaign status failed', { error: err });
      await msg.nak();
      return;
    }

    if (status === CAMPAIGN_STATUS_COMPLETED || status === CAMPAIGN_STATUS_FAILED) {
      log.info('campaign already terminal, skipping', { status });
      await msg.ack();
      return;
    }
    if (status === CAMPAIGN_STATUS_SENDING) {
      log.warn('campaign already in sending state, resuming');
    }

    let total;
    let chunks;
    try {
      const res = await this.batcher.streamAndChunk(ctx, payload, log);
      total = res.totalRecipients;
      chunks = res.chunksCreated;
    } catch (err) {
      log.error('stream-and-chunk failed', { error: err });
      await msg.nak();
      return;
    }

    if (total === 0) {
      try {
        await this.db.markCampaignCompleteEmpty(payload.campaignId, payload.workspaceId);
      } catch (err) {
        log.error('mark complete (empty segment) failed', { error: err });
        await msg.nak();
        return;
      }
      metrics.campaignsCompleted.inc();
      log.info('contacts resolved (empty segment), campaign completed');
      await msg.ack();
      return;
    }

    try {
      await this.db.updateCampaignStarted(payload.campaignId, payload.workspaceId, total);
    } catch (err) {
      log.error('update campaign started failed', { error: err });
      await msg.nak();
      return;
    }

    log.info('contacts resolved, chunks dispatched', {
      total_recipients: total,
      chunks_created: chunks,
    });
    await msg.ack();
  }
}
