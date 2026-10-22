import { ErrLockNotAcquired } from '../../infra/redis/client.js';
import { metrics } from '../../observability/metrics.js';
import { decodeMessageJson, getDeliveryAttempt } from '../../queue/consumers/registry.js';
import {
  Executor,
  STATUS_COMPLETED,
  STATUS_RUNNING,
  STATUS_WAITING,
  parseWorkflowNodes,
} from './executor.js';

export const SUBJECT_WORKFLOW_TRIGGER = 'workflow.trigger';
export const SUBJECT_WORKFLOW_REGISTER = 'workflow.register';

const MINUTE_MS = 60 * 1000;

export const RETRY_DELAYS_MS = [
  1 * MINUTE_MS,
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
];

export const MAX_ATTEMPTS = 5;

export class WorkflowTriggerHandler {
  constructor(db, pub, locker, maxRetries, logger) {
    this.db = db;
    this.executor = new Executor(db, pub, logger);
    this.locker = locker;
    this.maxRetries = maxRetries;
    this.logger = logger;
  }

  async handle(ctx, msg) {
    metrics.workflowTriggers.inc();

    let payload;
    try {
      payload = decodeMessageJson(msg);
    } catch (err) {
      this.logger.error('malformed workflow trigger, terminating', { error: err });
      await msg.term();
      return;
    }

    if (!payload?.workspaceId || !payload?.workflowId || !payload?.contactId) {
      this.logger.error('invalid workflow trigger payload, terminating', { payload });
      await msg.term();
      return;
    }

    const attempt = getDeliveryAttempt(msg);
    const log = this.logger.with({
      workflow_id: payload.workflowId,
      workspace_id: payload.workspaceId,
      contact_id: payload.contactId,
      event_id: payload.eventId,
      attempt,
    });
    log.info('trigger received');

    let wf;
    try {
      wf = await this.db.getWorkflow(payload.workflowId, payload.workspaceId);
    } catch (err) {
      log.error('load workflow failed', { error: err });
      await this.nak(msg, attempt, log);
      return;
    }

    if (!wf) {
      log.warn('workflow not found, terminating');
      await msg.term();
      return;
    }
    if (wf.status !== 'published') {
      log.info('workflow not published, skipping', { status: wf.status });
      await msg.ack();
      return;
    }

    let createdResult;
    try {
      createdResult = await this.db.createExecution(
        payload.workflowId,
        payload.workspaceId,
        payload.contactId,
        payload.eventId ?? '',
      );
    } catch (err) {
      log.error('create execution failed', { error: err });
      await this.nak(msg, attempt, log);
      return;
    }

    if (!createdResult.created) {
      log.info('execution already exists for this trigger, skipping');
      await msg.ack();
      return;
    }

    const execId = createdResult.id;
    metrics.workflowExecutionsStarted.inc();
    log.info('execution started', { execution_id: execId });

    const lockKey = `workflow:execution:${execId}`;
    const lockVal = `trigger-${payload.eventId ?? ''}`;
    try {
      await this.locker.acquireLock(lockKey, lockVal, 5 * MINUTE_MS);
    } catch (err) {
      if (err === ErrLockNotAcquired) {
        log.info('execution already running');
        await msg.ack();
        return;
      }
      log.error('acquire execution lock failed', { error: err });
      await this.nak(msg, attempt, log);
      return;
    }

    try {
      let nodes;
      try {
        nodes = parseWorkflowNodes(wf.nodes);
      } catch (err) {
        log.error('parse workflow nodes failed, terminating', { error: err });
        await this.db.failExecution(execId, `invalid nodes: ${err.message}`).catch(() => {});
        metrics.workflowFailures.inc();
        await msg.term();
        return;
      }

      const exec = {
        id: execId,
        workspaceId: payload.workspaceId,
        workflowId: payload.workflowId,
        contactId: payload.contactId,
        status: STATUS_RUNNING,
        currentNodeId: '',
      };

      let status;
      try {
        status = await this.executor.run(ctx, exec, nodes);
      } catch (err) {
        log.error('execution failed', { error: err });
        await this.db.failExecution(execId, err.message).catch(() => {});
        metrics.workflowFailures.inc();
        await this.nak(msg, attempt, log);
        return;
      }

      this.recordOutcome(status, log);
      await msg.ack();
    } finally {
      await this.locker.releaseLock(lockKey, lockVal).catch(() => {});
    }
  }

  recordOutcome(status, log) {
    if (status === STATUS_COMPLETED) {
      metrics.workflowCompletions.inc();
      log.info('workflow completed');
    } else if (status === STATUS_WAITING) {
      metrics.workflowDelaysScheduled.inc();
      log.info('workflow paused at delay node');
    }
  }

  async nak(msg, attempt, log) {
    if (attempt >= this.maxRetries) {
      log.error('max retries reached');
      metrics.workflowFailures.inc();
      await msg.term();
      return;
    }
    log.warn('retry scheduled');
    await msg.nak();
  }
}

export class WorkflowRegisterHandler {
  constructor(db, logger) {
    this.db = db;
    this.logger = logger;
  }

  async handle(_ctx, msg) {
    let payload;
    try {
      payload = decodeMessageJson(msg);
    } catch (err) {
      this.logger.error('malformed workflow register, terminating', { error: err });
      await msg.term();
      return;
    }

    if (!payload?.workspaceId || !payload?.workflowId) {
      this.logger.error('invalid workflow register payload, terminating');
      await msg.term();
      return;
    }

    let wf;
    try {
      wf = await this.db.getWorkflow(payload.workflowId, payload.workspaceId);
    } catch (err) {
      this.logger.error('load workflow on register failed', {
        error: err,
        workflow_id: payload.workflowId,
      });
      await msg.nak();
      return;
    }

    if (!wf) {
      this.logger.warn('workflow not found on register', {
        workflow_id: payload.workflowId,
      });
      await msg.term();
      return;
    }

    this.logger.info('workflow registered', {
      workflow_id: payload.workflowId,
      status: wf.status,
    });
    await msg.ack();
  }
}
