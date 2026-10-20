import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import { SESv2Client, GetEmailIdentityCommand } from '@aws-sdk/client-sesv2';

export const VerificationStatus = Object.freeze({
  Verified: 'Success',
  Pending: 'Pending',
  Failed: 'Failed',
});

const PERMANENT_ERROR_CODES = new Set([
  'MessageRejected',
  'MailFromDomainNotVerifiedException',
  'ConfigurationSetDoesNotExistException',
  'ConfigurationSetSendingPausedException',
  'AccountSendingPausedException',
  'InvalidParameterValue',
  'InvalidRenderingParameter',
  'AccessDeniedException',
  'ValidationException',
]);

/**
 * Reports whether an AWS SES error is permanent (non-retryable).
 * Unknown errors are treated as transient (returns false).
 * @param {unknown} err
 * @returns {boolean}
 */
export function isPermanentError(err) {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = err.Code || err.code || err.name;
  return typeof code === 'string' && PERMANENT_ERROR_CODES.has(code);
}

export class SesClient {
  /**
   * @param {{ sesV1: { send: Function }, sesV2?: { send: Function } }} clients
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor({ sesV1, sesV2 }, logger) {
    this.sesV1 = sesV1;
    this.sesV2 = sesV2;
    this.logger = logger;
  }

  /**
   * @param {string} region
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  static create(region, logger) {
    const sesV1 = new SESClient({ region });
    const sesV2 = new SESv2Client({ region });
    return new SesClient({ sesV1, sesV2 }, logger);
  }

  /**
   * Uses SES v2 GetEmailIdentity to check DKIM status.
   * @param {string} domain
   * @returns {Promise<'Success'|'Pending'|'Failed'>}
   */
  async checkDomainVerification(domain) {
    const out = await this.sesV2.send(
      new GetEmailIdentityCommand({ EmailIdentity: domain }),
    );
    const status = out?.DkimAttributes?.Status;
    if (!status) {
      return VerificationStatus.Pending;
    }
    if (status === 'SUCCESS') {
      return VerificationStatus.Verified;
    }
    if (status === 'FAILED' || status === 'TEMPORARY_FAILURE') {
      return VerificationStatus.Failed;
    }
    return VerificationStatus.Pending;
  }

  /**
   * Sends an email via SES v1 SendEmail.
   * @param {{
   *   from: string,
   *   fromName?: string,
   *   to: string[],
   *   replyTo?: string[],
   *   subject: string,
   *   htmlBody?: string,
   *   textBody?: string,
   *   tags?: Record<string, string>,
   * }} input
   * @returns {Promise<{ messageId: string }>}
   */
  async sendEmail(input) {
    if (!input.to || input.to.length === 0) {
      throw new Error('send: empty recipient list');
    }
    if (!input.from) {
      throw new Error('send: empty from address');
    }

    const source = input.fromName ? `${input.fromName} <${input.from}>` : input.from;

    const body = {};
    if (input.htmlBody) {
      body.Html = { Data: input.htmlBody, Charset: 'UTF-8' };
    }
    if (input.textBody) {
      body.Text = { Data: input.textBody, Charset: 'UTF-8' };
    }

    const tags = input.tags
      ? Object.entries(input.tags).map(([Name, Value]) => ({ Name, Value }))
      : undefined;

    const cmd = new SendEmailCommand({
      Source: source,
      Destination: { ToAddresses: input.to },
      Message: {
        Subject: { Data: input.subject ?? '', Charset: 'UTF-8' },
        Body: body,
      },
      ...(input.replyTo && input.replyTo.length > 0 ? { ReplyToAddresses: input.replyTo } : {}),
      ...(tags && tags.length > 0 ? { Tags: tags } : {}),
    });

    const out = await this.sesV1.send(cmd);
    return { messageId: out?.MessageId ?? '' };
  }
}
