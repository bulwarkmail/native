import type { BodyPart, Email } from '../api/types';
import { hasMeaningfulHtmlBody, plainTextToSafeHtml } from './email-html';

export interface PickedBody {
  /** The HTML alternative, when the message really has one. */
  html: string | null;
  /** The plain-text alternative, when it is a distinct part. */
  text: string | null;
  /** The HTML parts alone, when text parts are joined into `html`. */
  ownHtml?: string;
}

function partType(part: BodyPart): 'html' | 'text' | 'other' {
  const t = (part.type || '').split(';')[0].trim().toLowerCase();
  if (!t) return 'other';
  if (t === 'text/html') return 'html';
  if (t === 'text/plain') return 'text';
  return 'other';
}

interface TextPart { id: string; kind: 'html' | 'text'; value: string }

/** The HTML and text parts of one body list, in order. `untyped` is what a part without a type counts as. */
function textParts(
  list: BodyPart[] | undefined,
  values: NonNullable<Email['bodyValues']>,
  untyped: 'html' | 'text',
): TextPart[] {
  const out: TextPart[] = [];
  for (const part of list ?? []) {
    if (!part.partId) continue;
    const value = values[part.partId]?.value;
    const kind = part.type ? partType(part) : untyped;
    if (!value || kind === 'other') continue;
    out.push({ id: part.partId, kind, value });
  }
  return out;
}

const joinText = (parts: TextPart[]) => parts
  .map((p, i) => (i < parts.length - 1 && !p.value.endsWith('\n') ? `${p.value}\n` : p.value))
  .join('');

/** Parts as one HTML body: a text part among them goes in escaped, its line breaks and links kept. */
const joinHtml = (parts: TextPart[]) => parts
  .map((p) => (p.kind === 'html' ? p.value : `<div>${plainTextToSafeHtml(p.value).replace(/\r?\n/g, '<br>')}</div>`))
  .join('');

/**
 * Pick the HTML and text bodies of a message per RFC 8621 §4.1.4.
 *
 * Each list holds every text part of that alternative: a message with a
 * picture or a file between two paragraphs, or a footer a mailing list added,
 * has more than one, and they are not in `attachments`. They are joined in
 * order.
 *
 * An HTML-only message exposes the SAME part in `textBody` and `htmlBody`
 * (the server's best-effort alternative), and a text-only message likewise
 * lists its text part in both. Treating `textBody[0]` as a real alternative
 * without comparing part ids rendered HTML-only mail as raw source (native
 * #46) and quoted it that way in replies. Routing is by the part's `type`
 * first and by distinct `partId` second: there is a text alternative only
 * when the text list holds no HTML and has a text of its own.
 */
export function pickEmailBody(
  email: Pick<Email, 'htmlBody' | 'textBody' | 'bodyValues'>,
): PickedBody {
  const values = email.bodyValues ?? {};
  const htmlList = textParts(email.htmlBody, values, 'html');
  const shownInHtml = new Map(htmlList.map((p) => [p.id, p.kind]));
  const textList = textParts(email.textBody, values, 'text')
    .map((p) => ({ ...p, kind: shownInHtml.get(p.id) ?? p.kind }));
  const isHtml = (p: TextPart) => p.kind === 'html';

  const source = htmlList.some(isHtml) ? htmlList : textList.some(isHtml) ? textList : null;
  if (!source) return { html: null, text: joinText(textList.length > 0 ? textList : htmlList) || null };

  const hasOwnText = !textList.some(isHtml)
    && textList.some((p) => !shownInHtml.has(p.id) && p.value.trim() !== '');
  return {
    html: joinHtml(source),
    text: hasOwnText ? joinText(textList) : null,
    ...(source.every(isHtml) ? null : { ownHtml: source.filter(isHtml).map((p) => p.value).join('') }),
  };
}

/**
 * True when a part the viewer shows (an HTML or text body part) came back cut
 * off at `maxBodyValueBytes`. Truncated text/* attachments, which
 * `fetchAllBodyValues` also returns, don't count. (#884)
 */
export function hasTruncatedDisplayedBody(
  email: Pick<Email, 'htmlBody' | 'textBody' | 'bodyValues'>,
): boolean {
  const values = email.bodyValues;
  if (!values) return false;
  return [...textParts(email.htmlBody, values, 'html'), ...textParts(email.textBody, values, 'text')]
    .some((p) => values[p.id]?.isTruncated);
}

/**
 * Which alternative to render: the HTML part unless it is a minimal
 * auto-generated wrapper around the text alternative (which would collapse
 * newlines) - the webmail's `hasMeaningfulHtmlBody` preference.
 */
export function selectRenderableHtml(picked: PickedBody): string | null {
  if (!picked.html) return null;
  if (!picked.text) return picked.html;
  return hasMeaningfulHtmlBody(picked.ownHtml ?? picked.html) ? picked.html : null;
}

/** Plain-text body for quoting / quick reply; never returns HTML source. */
export function plainTextBody(email: Pick<Email, 'htmlBody' | 'textBody' | 'bodyValues' | 'preview'>): string {
  const picked = pickEmailBody(email);
  if (picked.text) return picked.text;
  return email.preview ?? '';
}
