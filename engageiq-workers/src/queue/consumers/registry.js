import { AckPolicy, DeliverPolicy, nanos } from 'nats';

const decoder = new TextDecoder();

/**
 * Decodes a JetStream message's raw bytes as UTF-8 and parses JSON.
 * @param {{ data: Uint8Array|Buffer|string }} msg
 */
export function decodeMessageJson(msg) {
  const raw = typeof msg.data === 'string' ? msg.data : decoder.decode(msg.data);
  return JSON.parse(raw);
}

/**
 * Returns the 1-based delivery attempt count from a JetStream message.
 * @param {{ info?: { deliveryCount?: number } }} msg
 * @returns {number}
 */
export function getDeliveryAttempt(msg) {
  const count = msg?.info?.deliveryCount;
  return typeof count === 'number' && count > 0 ? count : 1;
}

export class ConsumerRegistry {
  /**
   * @param {import('../../infra/nats/client.js').NatsClient} natsClient
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(natsClient, logger) {
    this.nats = natsClient;
    this.logger = logger;
    this.activeConsumers = [];
    this.abortController = new AbortController();
  }

  /**
   * Registers a durable JetStream consumer and begins dispatching messages.
   * @param {{
   *   stream: string,
   *   subject: string,
   *   durableName: string,
   *   maxDeliver: number,
   *   ackWaitMs: number,
   *   backOffMs?: number[],
   *   handler: (ctx: { signal: AbortSignal }, msg: any) => Promise<void>,
   *   handlerTimeoutMs?: number,
   * }} cfg
   */
  async register(cfg) {
    const handlerTimeoutMs = cfg.handlerTimeoutMs || 30_000;

    const consumerCfg = {
      durable_name: cfg.durableName,
      filter_subject: cfg.subject,
      ack_policy: AckPolicy.Explicit,
      ack_wait: nanos(cfg.ackWaitMs),
      max_deliver: cfg.maxDeliver,
      deliver_policy: DeliverPolicy.All,
    };
    if (cfg.backOffMs && cfg.backOffMs.length > 0) {
      consumerCfg.backoff = cfg.backOffMs.map((ms) => nanos(ms));
    }

    await this.nats.jsm.consumers.add(cfg.stream, consumerCfg);
    const consumer = await this.nats.js.consumers.get(cfg.stream, cfg.durableName);
    const messages = await consumer.consume();
    this.activeConsumers.push(messages);

    this.logger.info('consumer registered', {
      durable: cfg.durableName,
      subject: cfg.subject,
      max_deliver: cfg.maxDeliver,
    });

    (async () => {
      try {
        for await (const msg of messages) {
          await this.dispatch({ ...cfg, handlerTimeoutMs }, msg);
        }
      } catch (err) {
        if (!this.abortController.signal.aborted) {
          this.logger.error('consumer loop exited with error', {
            durable: cfg.durableName,
            error: err,
          });
        }
      }
    })();
  }

  async dispatch(cfg, msg) {
    const timeoutController = new AbortController();
    const signal = AbortSignal.any([this.abortController.signal, timeoutController.signal]);
    const timer = setTimeout(() => timeoutController.abort(new Error('handler timeout')), cfg.handlerTimeoutMs);

    try {
      await cfg.handler({ signal }, msg);
    } catch (err) {
      this.logger.error('handler threw unhandled error', {
        error: err,
        subject: cfg.subject,
      });
      try {
        await msg.nak();
      } catch {
        // ignore nak error on shutdown
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async stop() {
    this.abortController.abort(new Error('shutdown'));
    for (const messages of this.activeConsumers) {
      try {
        await messages.close();
      } catch {
        // ignore close errors during shutdown
      }
    }
  }
}
