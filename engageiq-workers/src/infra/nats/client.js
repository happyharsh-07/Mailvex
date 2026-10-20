import { connect, nanos, RetentionPolicy } from 'nats';

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export const STREAM_CONFIGS = [
  {
    name: 'DOMAIN',
    subjects: ['domain.>'],
    retention: RetentionPolicy.Workqueue,
  },
  {
    name: 'EMAIL_SEND',
    subjects: ['email.send.>'],
    retention: RetentionPolicy.Workqueue,
    max_age: nanos(24 * HOUR_MS),
  },
  {
    name: 'CAMPAIGN',
    subjects: ['campaign.>'],
    retention: RetentionPolicy.Workqueue,
    max_age: nanos(48 * HOUR_MS),
    duplicate_window: nanos(30 * MINUTE_MS),
  },
  {
    name: 'EMAIL_EVENTS',
    subjects: ['email.delivery.>'],
    retention: RetentionPolicy.Limits,
    max_age: nanos(7 * 24 * HOUR_MS),
    duplicate_window: nanos(10 * MINUTE_MS),
  },
  {
    name: 'EVENTS_RAW',
    subjects: ['events.raw.>'],
    retention: RetentionPolicy.Workqueue,
    max_age: nanos(48 * HOUR_MS),
    duplicate_window: nanos(24 * HOUR_MS),
  },
  {
    name: 'WORKFLOW',
    subjects: ['workflow.>'],
    retention: RetentionPolicy.Limits,
    max_age: nanos(7 * 24 * HOUR_MS),
    duplicate_window: nanos(10 * MINUTE_MS),
  },
  {
    name: 'SEGMENTS',
    subjects: ['segment.>'],
    retention: RetentionPolicy.Workqueue,
    max_age: nanos(24 * HOUR_MS),
    duplicate_window: nanos(5 * MINUTE_MS),
  },
];

function isStreamNotFoundError(err) {
  if (!err) return false;
  if (err.code === '404' || err.api_error?.code === 404 || err.api_error?.err_code === 10059) {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('stream not found') || msg.includes('404');
}

export class NatsClient {
  /**
   * @param {import('nats').NatsConnection} conn
   * @param {import('nats').JetStreamClient} js
   * @param {import('nats').JetStreamManager} jsm
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(conn, js, jsm, logger) {
    this.conn = conn;
    this.js = js;
    this.jsm = jsm;
    this.logger = logger;
  }

  /**
   * Connects to NATS, initializes JetStream, and ensures all worker streams exist.
   * @param {string} url
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   * @param {{ connectFn?: typeof connect }} [options]
   */
  static async create(url, logger, options = {}) {
    const connectFn = options.connectFn ?? connect;
    const nc = await connectFn({
      servers: url,
      name: 'mailvex-workers',
      reconnect: true,
      maxReconnectAttempts: -1,
      reconnectTimeWait: 2000,
    });

    (async () => {
      for await (const s of nc.status()) {
        if (s.type === 'disconnect' || s.type === 'error') {
          logger.warn('nats disconnected', { type: s.type, data: String(s.data ?? '') });
        } else if (s.type === 'reconnect') {
          logger.info('nats reconnected', { server: String(s.data ?? '') });
        }
      }
    })().catch(() => {});

    let jsm;
    let js;
    try {
      jsm = await nc.jetstreamManager();
      js = nc.jetstream();
      const client = new NatsClient(nc, js, jsm, logger);
      await client.ensureStreams();
      return client;
    } catch (err) {
      await nc.close().catch(() => {});
      throw err;
    }
  }

  async ensureStreams() {
    for (const cfg of STREAM_CONFIGS) {
      try {
        await this.jsm.streams.info(cfg.name);
        await this.jsm.streams.update(cfg.name, cfg);
      } catch (err) {
        if (isStreamNotFoundError(err)) {
          await this.jsm.streams.add(cfg);
        } else {
          throw new Error(`ensure stream ${cfg.name}: ${err.message}`, { cause: err });
        }
      }
    }
  }

  async close() {
    await this.conn.drain().catch(() => this.conn.close());
  }
}
