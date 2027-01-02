// Signature helpers for the composer. Port of the webmail's
// lib/signature-utils.ts plus the embedded-signature block builder from
// components/email/email-composer.tsx (buildEmbeddedSignatureHtml).
//
// The RN editor is a plain contenteditable (no Tiptap atom), so the signature
// is bracketed by `data-signature-block` marker paragraphs and is always
// editable. The markers let an identity switch swap just the signature
// without touching the draft text or the quoted message.

import { stripDangerousTags } from './email-html';
import { htmlToPlainText } from './compose-html';

export type SignatureSource = {
  textSignature?: string;
  htmlSignature?: string;
} | null | undefined;

export const SIGNATURE_RANGE_MARKER = 'data-signature-block';

const SIGNATURE_ALLOWED_TAGS = new Set([
  'p', 'br', 'b', 'strong', 'i', 'em', 'u', 'a', 'span', 'div', 'img',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'ul', 'ol', 'li',
]);
const SIGNATURE_ALLOWED_ATTRS = new Set([
  'href', 'style', 'class', 'src', 'alt', 'width', 'height', 'title',
  'cellpadding', 'cellspacing', 'border', 'valign', 'align', 'bgcolor',
  'colspan', 'rowspan',
]);

/**
 * Sanitize an HTML signature for storage and for the outgoing message. A
 * regex allowlist stands in for the webmail's DOMPurify config
 * (SIGNATURE_SANITIZE_CONFIG): formatting, lists, links, images and tables only; no
 * script, no event handlers, no external URI schemes; images only over https:
 * or as a base64 raster data: URI.
 */
export function sanitizeSignatureHtml(html: string): string {
  if (!html?.trim()) return '';
  const stripped = stripDangerousTags(html);
  return stripped.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (full, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    if (!SIGNATURE_ALLOWED_TAGS.has(tag)) return '';
    if (full.startsWith('</')) return `</${tag}>`;
    const attrs: string[] = [];
    const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(rawAttrs)) !== null) {
      const name = m[1].toLowerCase();
      if (!SIGNATURE_ALLOWED_ATTRS.has(name)) continue;
      const value = m[3] ?? m[4] ?? m[5] ?? '';
      if (name === 'href' && !/^(https?:|mailto:|tel:)/i.test(value.trim())) continue;
      if (name === 'src' && !/^(?:https:\/\/|data:image\/(?:png|jpe?g|gif|webp);base64,)/i.test(value.trim())) {
        // An image with a disallowed source is dropped entirely.
        return '';
      }
      if (name === 'style' && /expression\s*\(|url\s*\(\s*['"]?\s*javascript:/i.test(value)) continue;
      attrs.push(`${name}="${value.replace(/"/g, '&quot;')}"`);
    }
    const selfClose = /\/\s*$/.test(rawAttrs) ? ' /' : '';
    return `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}${selfClose}>`;
  });
}

function normalizeSignatureLineBreaks(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function hasSignature(signature?: SignatureSource): boolean {
  return !!(signature?.htmlSignature?.trim() || signature?.textSignature?.trim());
}

/**
 * The identity whose signature a message sent as `identity` carries: its own,
 * or - for an alias or shared identity without one - the primary identity's
 * (the first that can't be deleted, else the first). Null when neither has a
 * signature.
 */
export function signatureIdentityFor<T extends { textSignature?: string; htmlSignature?: string; mayDelete?: boolean }>(
  identity: T | null | undefined,
  identities: T[],
  options: { pickedByUser?: boolean } = {},
): T | null {
  if (!identity) return null;
  if (hasSignature(identity)) return identity;
  // An identity the user picked by hand keeps its own, also an empty one:
  // switching to a team address without a signature sent the team mail with
  // the personal signature (webmail email-composer.tsx ownSignatureIdentity).
  if (options.pickedByUser) return null;
  const primary = identities.find((i) => !i.mayDelete) ?? identities[0];
  return primary && hasSignature(primary) ? primary : null;
}

/**
 * Whether the signature starts with its own "-- " delimiter line. Many do
 * (imported from other clients, or set on the server), and the composer's
 * own separator on top of it showed two delimiter lines (webmail
 * lib/signature-delimiter.ts).
 */
export function signatureHasOwnDelimiter(signature?: SignatureSource | null): boolean {
  const text = signature?.textSignature?.trim()
    ? signature.textSignature
    : signature?.htmlSignature?.trim()
      ? htmlToPlainText(sanitizeSignatureHtml(signature.htmlSignature))
      : '';
  const firstLine = text.replace(/\r\n?/g, '\n').replace(/^\s*\n/, '').split('\n')[0];
  return /^--[ \t ]*$/.test(firstLine);
}

/** Whether to add the "-- " separator line in front of this signature. */
export function wantsSignatureSeparator(enabled: boolean | undefined, signature?: SignatureSource | null): boolean {
  return enabled !== false && !signatureHasOwnDelimiter(signature);
}

export function getPlainTextSignature(signature?: SignatureSource): string {
  if (signature?.textSignature?.trim()) {
    return normalizeSignatureLineBreaks(signature.textSignature);
  }

  if (signature?.htmlSignature?.trim()) {
    return htmlToPlainText(sanitizeSignatureHtml(signature.htmlSignature));
  }

  return '';
}

export function appendPlainTextSignature(
  body: string,
  signature?: SignatureSource,
  options: { separator?: boolean } = {},
): string {
  const plainTextSignature = getPlainTextSignature(signature);
  if (!plainTextSignature) {
    return body;
  }

  const sep = wantsSignatureSeparator(options.separator, signature) ? '\n\n-- \n' : '\n\n';
  return `${body}${sep}${plainTextSignature}`;
}

/**
 * A plain-text reply signed the way the composer signs one: the signature
 * between the reply and the quote (`above_quote`), or at the very end.
 */
export function signPlainTextReply(
  reply: string,
  quote: string,
  signature: SignatureSource,
  options: { position: 'above_quote' | 'below_quote'; separator: boolean },
): string {
  const quoted = quote ? `\n\n${quote}` : '';
  if (options.position === 'above_quote') {
    return `${appendPlainTextSignature(reply, signature, options)}${quoted}`;
  }
  return appendPlainTextSignature(`${reply}${quoted}`, signature, options);
}

/**
 * Whether a plain-text body already ends with the identity's signature.
 */
export function plainTextBodyHasSignature(
  body: string,
  signature?: SignatureSource,
): boolean {
  const plainTextSignature = getPlainTextSignature(signature);
  if (!plainTextSignature) {
    return false;
  }
  return normalizeSignatureLineBreaks(body).endsWith(plainTextSignature);
}

/**
 * The plain-text body with a trailing signature - and the `-- ` separator
 * line in front of it - removed. Returns the body unchanged when it does not
 * end with the identity's signature.
 */
export function plainTextBodyWithoutSignature(
  body: string,
  signature?: SignatureSource,
): string {
  const plainTextSignature = getPlainTextSignature(signature);
  if (!plainTextSignature) {
    return body;
  }
  const normalized = normalizeSignatureLineBreaks(body);
  if (!normalized.endsWith(plainTextSignature)) {
    return body;
  }
  return normalized
    .slice(0, normalized.length - plainTextSignature.length)
    .replace(/\n*(?:-- ?)?\n*$/, '');
}

/**
 * Where a plain-text body carries the signature, its separator included: the
 * last place it stands as a block of its own. Null when it doesn't.
 */
function plainTextSignatureRange(body: string, signature?: SignatureSource): { start: number; end: number } | null {
  const text = getPlainTextSignature(signature);
  if (!text) return null;
  for (let at = body.lastIndexOf(text); at !== -1; at = at > 0 ? body.lastIndexOf(text, at - 1) : -1) {
    const end = at + text.length;
    const lead = /\n{0,2}(?:-- ?\n)?$/.exec(body.slice(0, at))?.[0].length ?? 0;
    if ((lead >= 2 || at === lead) && (end === body.length || body[end] === '\n')) return { start: at - lead, end };
  }
  return null;
}

/** Zero-based quote line, only when our signature is the block immediately before it. */
export function signatureQuoteLine(body: string, header: string | undefined, signature: SignatureSource): number | undefined {
  if (!header || !signature) return undefined;
  const lines = body.split(/\r?\n/);
  const line = lines.indexOf(header);
  if (line <= 0) return undefined;
  const before = lines.slice(0, line).join('\n').replace(/\n+$/, '');
  return plainTextSignatureRange(before, signature)?.end === before.length ? line : undefined;
}

/** Where the quote that opens with `firstLine` starts, the blank lines above it included; -1 without one. */
function plainTextQuoteStart(body: string, firstLine?: string | null): number {
  if (!firstLine) return -1;
  let at = body.indexOf(firstLine);
  if (at > 0 && body[at - 1] !== '\n') return -1;
  while (at > 0 && body[at - 1] === '\n') at -= 1;
  return at;
}

/**
 * A plain-text body with the signature of `previous` replaced by that of
 * `next`, where it stands; without one, `next`'s goes in at the end, or in
 * front of the quote whose first line is `aboveQuote`. Everything else stays
 * as written.
 */
export function swapPlainTextSignature(
  body: string,
  previous: SignatureSource,
  next: SignatureSource,
  options: { separator?: boolean; aboveQuote?: string | null } = {},
): string {
  if (options.aboveQuote) body = body.replace(/\r\n/g, '\n');
  const quoteAt = plainTextQuoteStart(body, options.aboveQuote);
  const own = quoteAt === -1 ? body : body.slice(0, quoteAt);
  const tail = quoteAt === -1 ? '' : body.slice(quoteAt);
  const quote = tail && !tail.startsWith('\n') ? `\n\n${tail}` : tail;
  const range = plainTextSignatureRange(own, previous);
  if (range) {
    return `${own.slice(0, range.start)}${appendPlainTextSignature('', next, options)}${own.slice(range.end)}${quote}`;
  }
  const text = plainTextBodyHasSignature(own, previous) ? plainTextBodyWithoutSignature(own, previous) : own;
  const signed = appendPlainTextSignature(text, next, options);
  return signed ? `${signed}${quote}` : tail;
}

/** `text` added to a plain-text body, in front of the signature it ends with. */
export function insertBeforePlainTextSignature(body: string, text: string, signature?: SignatureSource): string {
  const range = plainTextSignatureRange(body, signature);
  if (!range || body.slice(range.end).trim()) return `${body}${text}`;
  return `${body.slice(0, range.start)}${text}${body.slice(range.start)}`;
}

function escapeText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>');
}

/**
 * Append a signature to an HTML body, preserving rich formatting (quick
 * reply path, no markers).
 */
export function appendHtmlSignature(
  htmlBody: string,
  signature?: SignatureSource,
  options: { separator?: boolean } = {},
): string {
  const sep = wantsSignatureSeparator(options.separator, signature) ? '<br><br>-- <br>' : '<br><br>';

  if (signature?.htmlSignature?.trim()) {
    return `${htmlBody}${sep}${sanitizeSignatureHtml(signature.htmlSignature)}`;
  }

  if (signature?.textSignature?.trim()) {
    return `${htmlBody}${sep}${escapeText(signature.textSignature)}`;
  }

  return htmlBody;
}

/**
 * Render the embedded, editable signature range: a `-- ` separator paragraph
 * (or an empty start marker), the signature, and an end marker. Returns ''
 * when the identity has no signature.
 */
export function buildEmbeddedSignatureHtml(
  identity: SignatureSource,
  options: { separator: boolean },
): string {
  const startMarker = wantsSignatureSeparator(options.separator, identity)
    ? `<p ${SIGNATURE_RANGE_MARKER}="separator">-- </p>`
    : `<p ${SIGNATURE_RANGE_MARKER}="start"></p>`;
  const endMarker = `<p ${SIGNATURE_RANGE_MARKER}="end"><br></p>`;
  if (identity?.htmlSignature?.trim()) {
    return `${startMarker}<div ${SIGNATURE_RANGE_MARKER}="body">${sanitizeSignatureHtml(identity.htmlSignature)}</div>${endMarker}`;
  }
  if (identity?.textSignature?.trim()) {
    return `${startMarker}<p ${SIGNATURE_RANGE_MARKER}="body">${escapeText(identity.textSignature)}</p>${endMarker}`;
  }
  return '';
}

// The end marker is the empty line under the signature, so a tap below the
// signature puts the caret there; its content (group 1) may be text the user
// typed.
const SIGNATURE_RANGE_RE = new RegExp(
  `<p\\s+${SIGNATURE_RANGE_MARKER}=["'](?:separator|start)["'][^>]*>[\\s\\S]*?<p\\s+${SIGNATURE_RANGE_MARKER}=["']end["'][^>]*>((?:(?!</p>)[\\s\\S])*)</p>`,
  'i',
);

/**
 * Text typed into the end marker is the user's, not part of the signature:
 * kept as an ordinary paragraph after it (webmail compose-format.ts
 * removeSignatureRange).
 */
function keptEndText(endContent: string): string {
  const text = endContent
    .replace(/<br\s*\/?>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;| /g, ' ')
    .trim();
  return text ? `<p>${endContent}</p>` : '';
}

/** True when the body carries an embedded signature range. */
export function containsEmbeddedSignature(html: string): boolean {
  return SIGNATURE_RANGE_RE.test(html);
}

/**
 * Replace the embedded signature range with `nextSignatureHtml` (which may
 * be '' to remove it). When the body has no range yet, the signature is
 * appended at the end. Returns the body unchanged when nothing changes.
 */
export function spliceSignature(html: string, nextSignatureHtml: string): string {
  if (SIGNATURE_RANGE_RE.test(html)) {
    return html.replace(SIGNATURE_RANGE_RE, (_m, end: string) => `${nextSignatureHtml}${keptEndText(end)}`);
  }
  if (!nextSignatureHtml) return html;
  return `${html}${nextSignatureHtml}`;
}

/** The body without its embedded signature range. */
export function stripEmbeddedSignature(html: string): string {
  return html.replace(SIGNATURE_RANGE_RE, (_m, end: string) => keptEndText(end));
}

/**
 * Insert the signature range in front of the quoted block (`On … wrote:` /
 * forwarded header) or, when there is none, at the end of the body.
 */
export function insertSignatureAboveQuote(html: string, signatureHtml: string, quoteStartMarker: string): string {
  if (!signatureHtml) return html;
  const idx = quoteStartMarker ? html.indexOf(quoteStartMarker) : -1;
  if (idx === -1) return `${html}${signatureHtml}`;
  return `${html.slice(0, idx)}${signatureHtml}${html.slice(idx)}`;
}
