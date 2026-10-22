import { metrics } from '../../observability/metrics.js';
import { decodeMessageJson, getDeliveryAttempt } from '../../queue/consumers/registry.js';
import { Enricher } from './enricher.js';

export const SUBJECT_EVENTS_RAW = 'events.raw.*';
export const SUBJECT_WORKFLOW_TRIGGER = 'workflow.trigger';

const MINUTE_MS = 60 * 1000;

export const RETRY_DELAYS_MS = [
  1 * MINUTE_MS,
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
];

export const MAX_ATTEMPTS = 5;

export function validatePayload(p) {
  if (!p || typeof p !== 'object') {
    throw new Error('nil payload');
  }
  if (!p.eventId || !p.workspaceId) {
    throw new Error(`missing required fields: eventId=${JSON.stringify(p.eventId)} workspaceId=${JSON.stringify(p.workspaceId)}`);
  }
  if (!p.eventType) {
    throw new Error('eventType is empty');
  }
}

export class EventsHandler {
  constructor(db, pub, maxRetries, logger) {
    this.db = db;
    this.enricher = new Enricher(db, logger);
    this.pub = pub;
    this.maxRetries = maxRetries;
    this.logger = logger;
  }

  async handle(_ctx, msg) {
    metrics.eventsProcessed.inc();

    let payload;
    try {
      payload = decodeMessageJson(msg);
    } catch (err) {
      this.logger.error('malformed event payload, terminating', { error: err });
      await msg.term();
      return;
    }

    try {
      validatePayload(payload);
    } catch (err) {
      this.logger.error('invalid event payload, terminating', {
        error: err,
        event_id: payload?.eventId,
      });
      await msg.term();
      return;
    }

    const attempt = getDeliveryAttempt(msg);
    const log = this.logger.with({
      event_id: payload.eventId,
      workspace_id: payload.workspaceId,
      event_type: payload.eventType,
      event_name: payload.eventName,
      attempt,
    });
    log.info('event received');

    // Idempotency: skip already-processed events.
    let status;
    try {
      status = await this.db.getRawEventStatus(payload.eventId, payload.workspaceId);
    } catch (err) {
      log.error('idempotency check failed', { error: err });
      await msg.nak();
      return;
    }
    if (status === 'processed') {
      metrics.duplicateDrops.inc();
      log.info('duplicate event, skipping');
      await msg.ack();
      return;
    }

    // Mark processing (idempotent).
    try {
      await this.db.markRawEventProcessing(payload.eventId, payload.workspaceId);
    } catch (err) {
      log.error('mark processing failed', { error: err });
      await msg.nak();
      return;
    }

    // Enrich.
    let result;
    try {
      result = await this.enricher.enrich(payload);
    } catch (err) {
      metrics.enrichFailures.inc();
      log.error('enrichment failed', { error: err });
      await this.handleTransient(msg, payload, attempt, err.message, log);
      return;
    }

    if (result.contactId) {
      log.Info?.('contact linked') ?? log.info('contact linked', { contact_id: result.contactId });
    }

    // Persist enriched event.
    try {
      await this.persistEnriched(payload, result);
    } catch (err) {
      log.error('persist enriched event failed', { error: err });
      await this.handleTransient(msg, payload, attempt, err.message, log);
      return;
    }

    // Evaluate workflow triggers.
    await this.evaluateWorkflowTriggers(payload, result.contactId, log);

    // Mark processed.
    try {
      await this.db.markRawEventProcessed(payload.eventId, payload.workspaceId);
    } catch (err) {
      log.error('mark processed failed (enriched event already persisted, acking)', { error: err });
    }

    log.info('enrichment success');
    await msg.ack();
  }

  async handleTransient(msg, payload, attempt, reason, log) {
    if (attempt >= this.maxRetries) {
      log.error('max retries reached, marking failed');
      try {
        await this.db.markRawEventFailed(payload.eventId, payload.workspaceId, reason);
      } catch (err) {
        log.warn('mark failed db error', { error: err });
      }
      metrics.enrichFailures.inc();
      await msg.term();
      return;
    }
    metrics.eventRetries.inc();
    log.warn('retry scheduled', { reason });
    await msg.nak();
  }

  async persistEnriched(payload, result) {
    await this.db.insertEnrichedEvent({
      workspaceId: payload.workspaceId,
      rawEventId: payload.eventId,
      contactId: result.contactId ?? '',
      userId: payload.userId ?? '',
      anonymousId: payload.anonymousId ?? '',
      eventType: payload.eventType,
      eventName: payload.eventName ?? '',
      properties: payload.properties ?? {},
      traits: result.mergedTraits ?? {},
      context: payload.context ?? {},
      enrichedData: result.enrichedData ?? {},
    });
  }

  async evaluateWorkflowTriggers(payload, contactId, log) {
    let triggers;
    try {
      triggers = await this.db.findMatchingWorkflowTriggers(
        payload.workspaceId,
        payload.eventType,
        payload.eventName ?? '',
      );
    } catch (err) {
      log.warn('workflow trigger lookup failed', { error: err });
      return;
    }

    for (const t of triggers || []) {
      const trigger = {
        workspaceId: payload.workspaceId,
        workflowId: t.workflowId,
        contactId: contactId ?? '',
        eventName: payload.eventName ?? '',
        eventId: payload.eventId,
      };
      const msgId = `wf-${t.workflowId}-${payload.eventId}`;
      try {
        await this.pub.publish(SUBJECT_WORKFLOW_TRIGGER, trigger, msgId);
      } catch (err) {
        log.warn('workflow trigger publish failed', {
          error: err,
          workflow_id: t.workflowId,
        });
        continue;
      }
      metrics.workflowsTriggered.inc();
      log.info('workflow trigger published', {
        workflow_id: t.workflowId,
        contact_id: contactId,
      });
    }
  }
}
