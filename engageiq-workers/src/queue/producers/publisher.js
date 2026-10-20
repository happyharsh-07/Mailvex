const encoder = new TextEncoder();

export class Publisher {
  /**
   * @param {import('../../infra/nats/client.js').NatsClient} natsClient
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(natsClient, logger) {
    this.js = natsClient.js;
    this.logger = logger;
  }

  /**
   * Marshals payload as JSON and publishes to subject. If msgId is non-empty,
   * sets JetStream Nats-Msg-Id deduplication key.
   * @param {string} subject
   * @param {unknown} payload
   * @param {string} [msgId='']
   */
  async publish(subject, payload, msgId = '') {
    const data = encoder.encode(JSON.stringify(payload));
    const opts = msgId ? { msgID: msgId } : undefined;
    try {
      await this.js.publish(subject, data, opts);
    } catch (err) {
      throw new Error(`publish ${subject}: ${err.message}`, { cause: err });
    }
  }
}
