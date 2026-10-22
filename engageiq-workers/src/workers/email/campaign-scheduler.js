import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SUBJECT_CAMPAIGN_START } from './batcher.js';

export const CAMPAIGN_SCHEDULER_BATCH = 20;

export class CampaignScheduler {
  /**
   * @param {{ getDueCampaigns: (limit: number) => Promise<Array<any>> }} db
   * @param {{ publish: (subject: string, payload: unknown, msgId?: string) => Promise<void> }} publisher
   * @param {number} intervalMs
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(db, publisher, intervalMs, logger) {
    this.db = db;
    this.publisher = publisher;
    this.intervalMs = intervalMs;
    this.logger = logger;
  }

  async run(signal) {
    this.logger.info('campaign scheduler started', { interval_ms: this.intervalMs });
    while (!signal.aborted) {
      try {
        await delay(this.intervalMs, undefined, { signal });
      } catch {
        break;
      }
      if (signal.aborted) break;
      await this.poll();
    }
    this.logger.info('campaign scheduler stopped');
  }

  async poll() {
    let due;
    try {
      due = await this.db.getDueCampaigns(CAMPAIGN_SCHEDULER_BATCH);
    } catch (err) {
      this.logger.error('campaign scheduler: fetch due campaigns failed', { error: err });
      return;
    }
    if (!due || due.length === 0) {
      return;
    }

    this.logger.info('campaign scheduler: firing due campaigns', { count: due.length });
    for (const c of due) {
      await this.fire(c);
    }
  }

  async fire(c) {
    const jobId = randomUUID();
    const payload = {
      jobId,
      workspaceId: c.workspaceId,
      campaignId: c.id,
      segmentId: c.segmentId,
      sender: {
        email: c.senderEmail,
        ...(c.senderName ? { name: c.senderName } : {}),
      },
      ...(c.replyTo ? { replyTo: c.replyTo } : {}),
      subject: c.subject,
      html: c.htmlBody,
      text: c.textBody,
    };

    try {
      await this.publisher.publish(SUBJECT_CAMPAIGN_START, payload, jobId);
    } catch (err) {
      this.logger.error('campaign scheduler: publish failed', {
        campaign_id: c.id,
        error: err,
      });
      return;
    }

    this.logger.info('campaign scheduler: campaign fired', {
      campaign_id: c.id,
      workspace_id: c.workspaceId,
    });
  }
}
