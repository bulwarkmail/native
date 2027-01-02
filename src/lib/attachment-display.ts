// Attachment-chip helpers for the reader: display names for unnamed parts,
// the parts that are hidden from the chip list, and preview classification.
// Ports of the webmail's `getAttachmentDisplayName`, the attachment filter
// chain in `components/email/email-viewer.tsx` and `lib/file-preview.ts`.

import type { Attachment, Email } from '../api/types';
import { pickEmailBody, selectRenderableHtml } from './email-body';
import { cidForms, extractCidRefs } from './email-html';
import { visibleFileName } from './file-name-rules';

const MIME_TYPE_LABELS: Record<string, string> = {
  'application/pdf': 'Document.pdf',
  'application/zip': 'Archive.zip',
  'application/x-zip-compressed': 'Archive.zip',
  'application/gzip': 'Archive.gz',
  'application/x-rar-compressed': 'Archive.rar',
  'application/x-7z-compressed': 'Archive.7z',
  'application/msword': 'Document.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Document.docx',
  'application/vnd.ms-excel': 'Spreadsheet.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Spreadsheet.xlsx',
  'application/vnd.ms-powerpoint': 'Presentation.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'Presentation.pptx',
  'text/plain': 'Text.txt',
  'text/html': 'Document.html',
  'text/csv': 'Data.csv',
  'application/json': 'Data.json',
  'application/xml': 'Data.xml',
  'application/octet-stream': 'Attachment',
  'message/rfc822': 'Email.eml',
};

export function getAttachmentDisplayName(name: string | null | undefined, mimeType?: string): string {
  // A direction override in a sender-chosen name can fake the file type
  // (`report<U+202E>fdp.exe` shows as `reportexe.pdf`).
  const shown = name ? visibleFileName(name) : '';
  if (shown) return shown;
  if (mimeType) {
    const base = mimeType.split(';')[0].trim().toLowerCase();
    const label = MIME_TYPE_LABELS[base];
    if (label) return label;
    const sub = base.split('/')[1];
    if (sub) {
      const clean = sub.replace(/^x-/, '').replace(/^vnd\./, '');
      return `Attachment.${clean}`;
    }
  }
  return 'Attachment';
}

const CAL_MIME = new Set(['text/calendar', 'application/ics', 'application/icalendar']);

export function isCalendarMimeType(type?: string | null): boolean {
  if (!type) return false;
  return CAL_MIME.has(type.split(';')[0].trim().toLowerCase());
}

/**
 * Machine-readable report parts: the delivery status of a bounce (RFC 3464),
 * the disposition of a read receipt (RFC 8098) and their RFC 6533 UTF-8
 * forms. A multipart/report needs them, but they are not files anyone
 * attached, so no view lists them and a forward leaves them out (webmail
 * lib/attachment-visibility.ts).
 */
const REPORT_PART_TYPES: ReadonlySet<string> = new Set([
  'message/delivery-status',
  'message/disposition-notification',
  'message/global-delivery-status',
  'message/global-disposition-notification',
]);

export function isReportPart(type?: string | null): boolean {
  return REPORT_PART_TYPES.has((type || '').split(';')[0].trim().toLowerCase());
}

export function isRfc822Attachment(att: Pick<Attachment, 'name' | 'type'>): boolean {
  const base = (att.type || '').split(';')[0].trim().toLowerCase();
  return base === 'message/rfc822' || /\.eml$/i.test(att.name || '');
}

export function isTnefAttachment(name?: string | null, type?: string | null): boolean {
  const lowerName = (name || '').toLowerCase();
  const lowerType = (type || '').split(';')[0].trim().toLowerCase();
  return (
    lowerName === 'winmail.dat'
    || lowerType === 'application/ms-tnef'
    || lowerType === 'application/vnd.ms-tnef'
  );
}

type PartLike = Pick<Attachment, 'cid' | 'type' | 'disposition'> & { size?: number | null };

const baseType = (type: string | null | undefined) => (type || '').split(';')[0].trim().toLowerCase();
const bareCid = (cid: string) => cid.replace(/^<|>$/g, '');

/**
 * True when a part is embedded in the rendered body and stays out of the chip
 * list while "hide inline images" is on. Port of the webmail's
 * `isEmbeddedInBody` (`lib/attachment-visibility.ts`):
 *  - declared inline images hide, referenced or not;
 *  - an explicit `attachment` disposition keeps its chip, unless the part
 *    only repeats an image the body embeds (Exchange's second copy, #1614);
 *  - otherwise a part hides only when the body references its Content-ID AND
 *    it is an image or generically typed (octet-stream, no type). Some senders
 *    ship the images their HTML embeds that way, with no disposition and no
 *    name, which showed up as nameless "Attachment" chips. A referenced part
 *    with a real non-image type keeps its chip, its only download.
 *
 * `referencedCids` are the Content-IDs the body's `cid:` references may mean
 * ({@link extractCidRefs}, {@link cidForms}). `parts` are all of the message's
 * attachment parts, `att` among them.
 *
 * With `plainText` (an HTML message shown as plain text) the body draws no
 * image, so every part keeps its chip, declared inline images included; only
 * an inline image the message also attaches as a copy leaves its chip to the
 * copy, so the file is listed once.
 */
export function isEmbeddedInBody(
  att: PartLike,
  referencedCids: ReadonlySet<string>,
  parts: readonly PartLike[] = [],
  options: { plainText?: boolean } = {},
): boolean {
  if (options.plainText) {
    return att.disposition !== 'attachment'
      && parts.some((part) => part.disposition === 'attachment' && isSameImage(att, part));
  }
  if (att.disposition === 'attachment') return isCopyOfEmbeddedImage(att, referencedCids, parts);
  return embedsItself(att, referencedCids);
}

/** Whether the body embeds the part by its own declaration or reference. */
function embedsItself(att: PartLike, referencedCids: ReadonlySet<string>): boolean {
  if (!att.cid) return false;
  const base = baseType(att.type);
  const isImage = base.startsWith('image/');
  if (att.disposition === 'inline' && isImage) return true;
  if (att.disposition === 'attachment') return false;
  if (!isImage && base && base !== 'application/octet-stream') return false;
  return referencedCids.has(bareCid(att.cid));
}

/**
 * Some senders (seen from Exchange Online) attach each image of the body a
 * second time: an `attachment` part with the Content-ID, type and size of the
 * embedded one. Such a copy hides as well, but only when the body references
 * that Content-ID and another part is the embedded image itself. Two
 * attachments never make each other copies.
 */
function isCopyOfEmbeddedImage(att: PartLike, referencedCids: ReadonlySet<string>, parts: readonly PartLike[]): boolean {
  if (!att.cid || !referencedCids.has(bareCid(att.cid))) return false;
  return parts.some((part) => isSameImage(att, part) && embedsItself(part, referencedCids));
}

/** Two parts that are the same image: Content-ID, type and size alike. */
export function isSameImage(a: PartLike, b: PartLike): boolean {
  if (a === b || !a.cid || !b.cid || typeof a.size !== 'number' || a.size <= 0) return false;
  const type = baseType(a.type);
  return type.startsWith('image/')
    && bareCid(a.cid) === bareCid(b.cid)
    && baseType(b.type) === type
    && b.size === a.size;
}

/**
 * A file name split before its extension, for renaming without changing the
 * type: "report.pdf" gives ["report", ".pdf"], "archive.tar.gz" gives
 * ["archive.tar", ".gz"]. A name with no extension ("README", ".bashrc",
 * "name.") comes back whole (webmail lib/attachment-name.ts).
 */
export function splitAttachmentName(name: string): [stem: string, ext: string] {
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) return [name.slice(0, dot), name.slice(dot)];
  return [name, ''];
}

/** Longest name a renamed copy may have, in characters (webmail DEFAULT_MAX_NAME_BYTES). */
const MAX_RENAMED_NAME = 255;

/** What is wrong with a typed file name, or null (webmail plainFileNameProblem). */
export function renameAttachmentProblem(name: string): 'tooLong' | 'chars' | null {
  if ([...name].length > MAX_RENAMED_NAME) return 'tooLong';
  // eslint-disable-next-line no-control-regex
  if (/[/\\\u0000-\u001f\u007f-\u009f]/.test(name)) return 'chars';
  return null;
}

export interface VisibleAttachmentOptions {
  hideInlineImageAttachments: boolean;
  /** The calendar part the invitation banner shows, if it does. */
  bannerPart: Attachment | null;
  /** True when a TNEF container was unpacked (its inner files are listed instead). */
  tnefUnpacked?: boolean;
  /** An HTML message shown as plain text: its inline images are listed (#1614). */
  plainText?: boolean;
}

/**
 * The attachments that get a chip. Mirrors the webmail filter chain:
 *  - parts the rendered HTML body embeds are hidden (see
 *    {@link isEmbeddedInBody}); a plain-text render embeds nothing;
 *  - the calendar part the invitation banner shows is hidden, and a copy of
 *    it (Google sends each invitation inline and as invite.ics);
 *  - MDN/DSN report parts are never listed;
 *  - winmail.dat is hidden once its content was extracted.
 */
export function visibleAttachments(
  email: Pick<Email, 'attachments' | 'htmlBody' | 'textBody' | 'bodyValues'>,
  opts: VisibleAttachmentOptions,
): Attachment[] {
  const all = email.attachments ?? [];
  // Scan the HTML the body actually renders, and only when a part could hide.
  const bodyCids: ReadonlySet<string> = opts.hideInlineImageAttachments && all.some((att) => att.cid)
    ? new Set(extractCidRefs(selectRenderableHtml(pickEmailBody(email)) ?? '').flatMap(cidForms))
    : new Set();
  return all.filter((att) => {
    if (isReportPart(att.type)) return false;
    if (opts.bannerPart && isCalendarMimeType(att.type) && isSameCalendarFile(att, opts.bannerPart)) return false;
    if (opts.tnefUnpacked && isTnefAttachment(att.name, att.type)) return false;
    if (opts.hideInlineImageAttachments && isEmbeddedInBody(att, bodyCids, all, { plainText: opts.plainText })) return false;
    return true;
  });
}

/** The same part, or a second one of the same size that doesn't carry another name. */
function isSameCalendarFile(a: Attachment, b: Attachment): boolean {
  if (a.blobId === b.blobId) return true;
  return !!a.size && a.size === b.size && (!a.name || !b.name || a.name === b.name);
}

export function formatSize(bytes?: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
