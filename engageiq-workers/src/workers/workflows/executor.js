import { randomUUID } from 'node:crypto';
import { parseDurationMs } from '../../config/config.js';
import { metrics } from '../../observability/metrics.js';

export const NODE_TYPE_TRIGGER = 'trigger';
export const NODE_TYPE_EMAIL = 'email';
export const NODE_TYPE_DELAY = 'delay';
export const NODE_TYPE_END = 'end';

export const STATUS_RUNNING = 'running';
export const STATUS_WAITING = 'waiting';
export const STATUS_COMPLETED = 'completed';
export const STATUS_FAILED = 'failed';

export function parseDelayDurationMs(cfg) {
  if (!cfg || typeof cfg !== 'object') {
    throw new Error("delay node config missing 'duration' or 'seconds'");
  }
  if (typeof cfg.duration === 'string') {
    return parseDurationMs(cfg.duration);
  }
  if (typeof cfg.seconds === 'number' && Number.isFinite(cfg.seconds)) {
    return cfg.seconds * 1000;
  }
  throw new Error("delay node config missing 'duration' or 'seconds'");
}

export function parseWorkflowNodes(data) {
  if (data === null || data === undefined) {
    return [];
  }
  if (typeof data === 'string' || Buffer.isBuffer(data)) {
    const s = data.toString('utf8').trim();
    if (!s || s === 'null' || s === '[]') {
      return [];
    }
    try {
      const parsed = JSON.parse(s);
      if (!Array.isArray(parsed)) {
        throw new Error('nodes must be an array');
      }
      return parsed;
    } catch (err) {
      throw new Error(`parse workflow nodes: ${err.message}`, { cause: err });
    }
  }
  if (Array.isArray(data)) {
    return data;
  }
  throw new Error('parse workflow nodes: unsupported format');
}

function buildNodeMap(nodes) {
  const map = new Map();
  for (const n of nodes) {
    map.set(n.id, n);
  }
  return map;
}

export class Executor {
  constructor(db, pub, logger) {
    this.db = db;
    this.pub = pub;
    this.logger = logger;
  }

  async run(_ctx, exec, nodes) {
    const nodeMap = buildNodeMap(nodes);
    let currentId = exec.currentNodeId || (nodes.length > 0 ? nodes[0].id : '');

    const log = this.logger.with({
      execution_id: exec.id,
      workflow_id: exec.workflowId,
      contact_id: exec.contactId,
    });

    while (true) {
      const node = nodeMap.get(currentId);
      if (!node) {
        throw new Error(`node "${currentId}" not found in workflow`);
      }

      log.info('node executed', { node_id: node.id, node_type: node.type });

      if (node.type === NODE_TYPE_TRIGGER) {
        if (!node.nextNode) {
          await this.db.completeExecution(exec.id);
          return STATUS_COMPLETED;
        }
        await this.db.advanceExecution(exec.id, node.nextNode, STATUS_RUNNING);
        currentId = node.nextNode;
        continue;
      }

      if (node.type === NODE_TYPE_EMAIL) {
        await this.executeEmail(exec, node, log);
        if (!node.nextNode) {
          await this.db.completeExecution(exec.id);
          return STATUS_COMPLETED;
        }
        await this.db.advanceExecution(exec.id, node.nextNode, STATUS_RUNNING);
        currentId = node.nextNode;
        continue;
      }

      if (node.type === NODE_TYPE_DELAY) {
        const delayMs = parseDelayDurationMs(node.config);
        const nextRunAt = new Date(Date.now() + delayMs);
        await this.db.scheduleDelay(exec.id, node.id, nextRunAt);
        log.info('delay scheduled', {
          node_id: node.id,
          delay_ms: delayMs,
          next_run_at: nextRunAt.toISOString(),
        });
        return STATUS_WAITING;
      }

      if (node.type === NODE_TYPE_END) {
        await this.db.completeExecution(exec.id);
        log.info('workflow completed', { execution_id: exec.id });
        return STATUS_COMPLETED;
      }

      throw new Error(`unsupported node type "${node.type}"`);
    }
  }

  async resumeFromDelay(ctx, exec, nodes) {
    const nodeMap = buildNodeMap(nodes);
    const delayNode = nodeMap.get(exec.currentNodeId);
    if (!delayNode) {
      throw new Error(`delay node "${exec.currentNodeId}" not found`);
    }
    if (!delayNode.nextNode) {
      await this.db.completeExecution(exec.id);
      return STATUS_COMPLETED;
    }
    await this.db.advanceExecution(exec.id, delayNode.nextNode, STATUS_RUNNING);
    exec.currentNodeId = delayNode.nextNode;
    return this.run(ctx, exec, nodes);
  }

  async executeEmail(exec, node, log) {
    const contact = await this.db.getContactForWorkflow(exec.contactId, exec.workspaceId);

    const cfg = node.config ?? {};
    const subject = typeof cfg.subject === 'string' ? cfg.subject : '';
    const html = typeof cfg.html === 'string' ? cfg.html : '';
    const text = typeof cfg.text === 'string' ? cfg.text : '';
    const fromEmail = typeof cfg.fromEmail === 'string' ? cfg.fromEmail : '';
    const fromName = typeof cfg.fromName === 'string' ? cfg.fromName : '';
    const replyTo = typeof cfg.replyTo === 'string' ? cfg.replyTo : '';

    if (!subject || (!html && !text)) {
      throw new Error(`email node ${node.id} missing subject or body`);
    }

    const toEmail = contact?.email ?? '';
    const toName = contact?.name ?? '';
    if (!toEmail) {
      log.warn('contact has no email, skipping email node', {
        contact_id: exec.contactId,
        node_id: node.id,
      });
      return;
    }

    const payload = {
      jobId: `wf-${exec.id}-${node.id}`,
      workspaceId: exec.workspaceId,
      sendId: randomUUID(),
      to: [{ email: toEmail, ...(toName ? { name: toName } : {}) }],
      from: { email: fromEmail, ...(fromName ? { name: fromName } : {}) },
      ...(replyTo ? { replyTo } : {}),
      subject,
      html,
      text,
      tags: { workflow_id: exec.workflowId, execution_id: exec.id },
      provider: 'ses',
    };

    const msgId = `wf-email-${exec.id}-${node.id}`;
    await this.pub.publish('email.send.transactional', payload, msgId);
    metrics.workflowEmailsTriggered.inc();
    log.info('email triggered', {
      node_id: node.id,
      to: toEmail,
    });
  }
}
