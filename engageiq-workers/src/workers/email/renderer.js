const TAG_RE = /<[^>]*>/g;
const WS_RE = /[ \t\r\f\v]+/g;
const EMPTY_RE = /\n{3,}/g;

export function htmlToText(html) {
  let s = html.replace(TAG_RE, ' ');
  s = s
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'");
  s = s.replace(WS_RE, ' ');
  s = s.replace(EMPTY_RE, '\n\n');
  return s.trim();
}

export class Renderer {
  /**
   * Prepares subject, HTML, and plain-text bodies for sending.
   * @param {{ subject?: string, html?: string, text?: string }} payload
   * @returns {{ subject: string, html: string, text: string }}
   */
  render(payload) {
    const out = {
      subject: (payload.subject ?? '').trim(),
      html: payload.html ?? '',
      text: payload.text ?? '',
    };
    if (!out.html && !out.text) {
      throw new Error('renderer: payload has no html or text body');
    }
    if (!out.text) {
      out.text = htmlToText(out.html);
    }
    return out;
  }
}
