// Turn a full JMAP Email (Drafts folder row, cancelled scheduled send, undone
// delayed send) into the composer's `draft` route param.

import type { Email } from '../api/types';
import type { ComposeDraftContext } from '../navigation/types';
import { messagePriorityFromHeaders } from './message-priority';
import { labelSourceHeaders } from './classification-labels';
import { draftSignatureAtEnd } from './draft-signature';
import { pickEmailBody } from './email-body';
import { sealedText } from './crypto/sealed-draft';

/**
 * The draft's bodies, by MIME type. A plain-text-only message lists its
 * text/plain part under `htmlBody` too (RFC 8621 §4.1.4), so only an html
 * part counts as HTML (webmail #649). Every text part is in: the composer
 * saves what it was given over the draft.
 */
export function draftBodies(email: Pick<Email, 'textBody' | 'htmlBody' | 'bodyValues'>): { htmlBody?: string; textBody?: string } {
  const { html, text } = pickEmailBody(email);
  return { htmlBody: html || undefined, textBody: text || undefined };
}

/** Whether the composer has to decrypt it first: a draft saved encrypted, or an encrypted message back from Sent. */
function encryptedDraft(email: Email, bodies: { htmlBody?: string; textBody?: string }): ComposeDraftContext['encrypted'] {
  const sealed = bodies.htmlBody ? null : sealedText(bodies.textBody);
  if (sealed) return { kind: 'draft', mode: sealed.mode };
  const type = email.bodyStructure?.type?.toLowerCase();
  if (type === 'multipart/encrypted') return { kind: 'message', mode: 'pgp', blobId: email.blobId };
  if (type === 'application/pkcs7-mime' || type === 'application/x-pkcs7-mime') return { kind: 'message', mode: 'smime', blobId: email.blobId };
  return undefined;
}

export function draftContextFromEmail(email: Email, jmapAccountId?: string): ComposeDraftContext {
  const { htmlBody, textBody } = draftBodies(email);
  const encrypted = encryptedDraft(email, { htmlBody, textBody });
  return {
    id: email.id,
    incomplete: [...(email.htmlBody ?? []), ...(email.textBody ?? [])].some((part) => {
      if (part.type && !/^text\/(plain|html)(?:;|$)/i.test(part.type)) return false;
      const body = part.partId && email.bodyValues?.[part.partId];
      return !body || body.isTruncated;
    }),
    jmapAccountId,
    from: email.from ?? undefined,
    to: email.to ?? undefined,
    cc: email.cc ?? undefined,
    bcc: email.bcc ?? undefined,
    subject: email.subject ?? '',
    htmlBody,
    textBody,
    // Inline images referenced from the body are re-hydrated by the composer;
    // everything else rides along as a blob reference.
    attachments: email.attachments ?? undefined,
    messageId: email.messageId ?? undefined,
    inReplyTo: email.inReplyTo ?? undefined,
    references: email.references ?? undefined,
    // Read back from the headers it was saved with (webmail #970).
    priority: messagePriorityFromHeaders(email.headers),
    keywords: email.keywords ?? undefined,
    // And its classification label.
    labelHeaders: labelSourceHeaders(email.headers),
    signatureAtEnd: draftSignatureAtEnd(email.headers),
    ...(encrypted ? { encrypted } : {}),
  };
}

/**
 * A row that should open the composer instead of the reader: anything in the
 * Drafts folder, or a message flagged `$draft` elsewhere.
 */
export function isDraftEmail(
  email: Pick<Email, 'keywords'> | null | undefined,
  mailboxRole?: string | null,
): boolean {
  if (mailboxRole === 'drafts') return true;
  return !!email?.keywords?.$draft;
}
