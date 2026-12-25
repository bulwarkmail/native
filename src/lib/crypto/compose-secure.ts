// Signing / encrypting from the composer (#58): which keys a send needs,
// whether every recipient has one, and turning the composer's outgoing
// message into the raw signed/encrypted blob that sendEmail imports. The
// plugins' onComposeSend (repos/plugins/bulwark-gpg/src/index.js,
// repos/plugins/smime/src/index.js) do the same with host.jmap.sendRaw.

import type { BccCopy } from '../../api/bcc-copies';
import type { OutgoingEmail } from '../../api/email';
import type { ContactCard, EmailAddress } from '../../api/types';
import { useCryptoKeysStore, keysForEmail, isChosenCertificate, isRecordCurrent, type CryptoKeyRecord, type PgpKeyRecord, type SmimeCertRecord } from '../../stores/crypto-keys-store';
import { generateMessageId } from '../email-threading';
import { messagePriorityHeaders } from '../message-priority';
import {
  base64Decode, base64Encode, binaryToBytes, bytesToBinary, decodeBody, formatHeader, formatAddress, parseEntity, toCrlf,
  type MimeAttachment, type MimeMessageInput,
} from './mime';
import { decryptMessage, detectPgp, encryptBytes } from './pgp';
import { buildSecureMessage, type SecureMode } from './secure-send';
import { ownKeyFor, unlockedPgpKey, unlockedSmimeKey } from './keyring';

export interface SecureChoice {
  mode: SecureMode;
  sign: boolean;
  encrypt: boolean;
}

export const NO_SECURE_CHOICE: SecureChoice = Object.freeze({ mode: 'pgp', sign: false, encrypt: false }) as SecureChoice;

export function isSecureChoice(choice: SecureChoice | null | undefined): choice is SecureChoice {
  return !!choice && (choice.sign || choice.encrypt);
}

/** A recipient key found in a contact card (JSContact cryptoKeys, vCard KEY). */
function keysFromContacts(kind: SecureMode, email: string, contacts: ContactCard[]): Array<string | Uint8Array> {
  const e = email.toLowerCase();
  const out: Array<string | Uint8Array> = [];
  for (const card of contacts) {
    const emails = Object.values(card.emails ?? {}).map((m) => (m.address ?? '').toLowerCase());
    if (!emails.includes(e)) continue;
    for (const key of Object.values(card.cryptoKeys ?? {})) {
      const decoded = decodeDataUri(key.uri);
      if (!decoded) continue;
      const type = (key.mediaType || decoded.type).toLowerCase();
      const text = new TextDecoder('utf-8', { fatal: false }).decode(decoded.bytes);
      if (kind === 'pgp' && (type.includes('pgp') || text.includes('BEGIN PGP PUBLIC KEY BLOCK'))) {
        if (text.includes('BEGIN PGP PUBLIC KEY BLOCK')) out.push(text);
      } else if (kind === 'smime' && (type.includes('pkix') || type.includes('x509') || type.includes('x-x509') || text.includes('BEGIN CERTIFICATE'))) {
        out.push(text.includes('BEGIN CERTIFICATE') ? base64Decode(text.replace(/-----[^-]+-----/g, '')) : decoded.bytes);
      }
    }
  }
  return out;
}

function decodeDataUri(uri: string | undefined): { type: string; bytes: Uint8Array } | null {
  const m = /^data:([^;,]*)((?:;[^,]*)*?),(.*)$/s.exec(uri ?? '');
  if (!m) return null;
  const isBase64 = /;base64/i.test(m[2]);
  try {
    const bytes = isBase64 ? base64Decode(decodeURIComponent(m[3])) : new TextEncoder().encode(decodeURIComponent(m[3]));
    return { type: m[1] || 'application/octet-stream', bytes };
  } catch {
    return null;
  }
}

export interface RecipientKeys {
  /** Armored PGP keys or DER certificates, one or more per found recipient. */
  found: Array<string | Uint8Array>;
  missing: string[];
}

/** Public keys for every recipient: the stored keys first, then contact cards. */
export function resolveRecipientKeys(kind: SecureMode, emails: string[], contacts: ContactCard[] = []): RecipientKeys {
  const keys = useCryptoKeysStore.getState().keys;
  const found: Array<string | Uint8Array> = [];
  const missing: string[] = [];
  for (const email of [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))]) {
    const stored = keysForEmail(keys, email).filter((k): k is CryptoKeyRecord => k.kind === kind && isRecordCurrent(k));
    // Not a certificate an app version kept from a signed message on its own.
    const usable = stored.filter((k) => k.kind === 'pgp' || (k.canEncrypt && isChosenCertificate(k)));
    if (usable.length) {
      for (const k of usable) found.push(k.kind === 'pgp' ? (k as PgpKeyRecord).publicKeyArmored : base64Decode((k as SmimeCertRecord).certificate));
      continue;
    }
    const fromContacts = keysFromContacts(kind, email, contacts);
    if (fromContacts.length) found.push(...fromContacts);
    else missing.push(email);
  }
  return { found, missing };
}

export interface SecureReadiness {
  /** Your own key for the From address (needed to sign, and to keep Sent readable). */
  ownKey?: CryptoKeyRecord;
  /** Recipients without a key (encrypt only). */
  missingRecipients: string[];
}

export function secureReadiness(choice: SecureChoice, fromEmail: string, recipients: string[], contacts: ContactCard[] = []): SecureReadiness {
  const ownKey = ownKeyFor(choice.mode, fromEmail);
  const missingRecipients = choice.encrypt ? resolveRecipientKeys(choice.mode, recipients, contacts).missing : [];
  return { ownKey, missingRecipients };
}

/** Header lines the composer's options add (priority, read receipt, Reply-To). */
function extraHeaders(outgoing: OutgoingEmail): string[] {
  const lines: string[] = [];
  if (outgoing.replyTo?.length) {
    lines.push(formatHeader('Reply-To', outgoing.replyTo.map(formatAddress).join(', ')));
  }
  for (const [prop, value] of Object.entries(messagePriorityHeaders(outgoing.priority))) {
    const name = /^header:([^:]+):/.exec(prop)?.[1];
    if (name) lines.push(formatHeader(name, value));
  }
  if (outgoing.requestReadReceipt && outgoing.from[0]?.email) lines.push(formatHeader('Disposition-Notification-To', outgoing.from[0].email));
  // The classification label (already folded).
  lines.push(...(outgoing.labelHeaderLines ?? []));
  return lines;
}

export class SecureSendError extends Error {
  code: 'no-own-key' | 'locked' | 'missing-recipients';
  detail?: string[];
  constructor(code: SecureSendError['code'], message: string, detail?: string[]) {
    super(message);
    this.name = 'SecureSendError';
    this.code = code;
    this.detail = detail;
  }
}

/** The uploaded messages of a secure send, as sendEmail takes them. */
export interface SecureSend {
  rawBlobId: string;
  /** Encrypted with Bcc: a message for each Bcc recipient `rawBlobId` is not encrypted to. */
  bccCopies?: BccCopy[];
}

/**
 * Who the message in Sent is encrypted to, and who gets one of their own: an
 * encrypted message names its keys, so no one may see a Bcc recipient's in
 * theirs. With Bcc recipients only, the first one's message is the one in Sent.
 */
export function splitEncryptedRecipients(outgoing: Pick<OutgoingEmail, 'to' | 'cc' | 'bcc'>): { shared: string[]; own: string[] } {
  const addresses = (list: EmailAddress[] | undefined, known: string[]) => {
    const seen = new Set(known.map((e) => e.toLowerCase()));
    return (list ?? []).map((r) => r.email.trim()).filter((e) => {
      if (!e || seen.has(e.toLowerCase())) return false;
      seen.add(e.toLowerCase());
      return true;
    });
  };
  const shared = addresses([...outgoing.to, ...(outgoing.cc ?? [])], []);
  const own = addresses(outgoing.bcc, shared);
  return shared.length ? { shared, own } : { shared: own.slice(0, 1), own: own.slice(1) };
}

/**
 * Build the signed/encrypted message for `outgoing` and upload it, and one
 * more for each Bcc recipient of an encrypted one. Everything is uploaded
 * before anything is sent. The own key must be unlocked first when signing
 * (the composer asks for the passphrase).
 *
 * A Bcc copy has a Message-ID of its own, since Gmail keeps one message per
 * id and would take one copy for another. Its References name the message in
 * Sent, so the answers to it join the conversation.
 */
export async function prepareSecureSend(
  outgoing: OutgoingEmail,
  choice: SecureChoice,
  deps: {
    contacts?: ContactCard[];
    fetchBlob: (blobId: string, name: string, type: string) => Promise<Uint8Array>;
    upload: (bytes: Uint8Array) => Promise<string>;
    /** The server is known to take the Bcc header off what it delivers. */
    removesBcc?: boolean;
  },
): Promise<SecureSend> {
  const fromEmail = outgoing.from[0]?.email ?? '';
  const own = ownKeyFor(choice.mode, fromEmail);
  if (!own) throw new SecureSendError('no-own-key', `No ${choice.mode === 'pgp' ? 'PGP key' : 'S/MIME certificate'} of yours for ${fromEmail}`);
  const { shared, own: hidden } = splitEncryptedRecipients(outgoing);
  if (choice.encrypt) {
    const { missing } = resolveRecipientKeys(choice.mode, [...shared, ...hidden], deps.contacts);
    if (missing.length) {
      throw new SecureSendError('missing-recipients', `No ${choice.mode === 'pgp' ? 'public key' : 'certificate'} for ${missing.join(', ')}`, missing);
    }
  }

  const attachments: MimeAttachment[] = [];
  for (const a of outgoing.attachments ?? []) {
    attachments.push({
      filename: a.name || 'attachment',
      contentType: a.type || 'application/octet-stream',
      content: await deps.fetchBlob(a.blobId, a.name || 'attachment', a.type || 'application/octet-stream'),
      cid: a.disposition === 'inline' ? a.cid : undefined,
    });
  }
  const input: MimeMessageInput = {
    from: outgoing.from[0],
    to: outgoing.to,
    cc: outgoing.cc,
    subject: outgoing.subject,
    textBody: outgoing.textBody,
    htmlBody: outgoing.htmlBody,
    attachments,
    inReplyTo: outgoing.inReplyTo,
    references: outgoing.references,
    messageId: outgoing.messageId,
    extraHeaders: extraHeaders(outgoing),
  };

  let build: (recipients: string[], outerHeaders?: string[], message?: MimeMessageInput) => Promise<Uint8Array>;
  if (choice.mode === 'pgp') {
    const record = own as PgpKeyRecord;
    const signingKey = choice.sign ? unlockedPgpKey(record.id) : null;
    if (choice.sign && !signingKey) throw new SecureSendError('locked', 'Unlock your PGP key to sign');
    build = (recipients, outerHeaders, message = input) => buildSecureMessage(message, choice, {
      pgp: {
        signingKey,
        // Encrypted to yourself too, so Sent stays readable.
        encryptionKeys: choice.encrypt
          ? [...(resolveRecipientKeys('pgp', recipients, deps.contacts).found as string[]), record.publicKeyArmored]
          : undefined,
      },
    }, outerHeaders);
  } else {
    const record = own as SmimeCertRecord;
    const unlocked = choice.sign ? unlockedSmimeKey(record.id) : undefined;
    if (choice.sign && !unlocked) throw new SecureSendError('locked', 'Unlock your S/MIME key to sign');
    build = (recipients, outerHeaders, message = input) => buildSecureMessage(message, choice, {
      smime: {
        signer: unlocked ? { pkcs8: unlocked.pkcs8, certificate: base64Decode(record.certificate), chain: record.chain.map(base64Decode), algorithm: record.algorithm } : undefined,
        recipientCerts: choice.encrypt ? resolveRecipientKeys('smime', recipients, deps.contacts).found as Uint8Array[] : undefined,
        senderCert: base64Decode(record.certificate),
      },
    }, outerHeaders);
  }

  // The header shows you the Bcc list in Sent. Only where the server surely
  // takes it off (RFC 8621 §7.5): To and Cc must not find it in theirs.
  const bcc = choice.encrypt && deps.removesBcc ? (outgoing.bcc ?? []).filter((r) => !!r.email.trim()) : [];
  const rawBlobId = await deps.upload(await build(shared, bcc.length ? [formatHeader('Bcc', bcc.map(formatAddress).join(', '))] : []));
  if (!choice.encrypt || hidden.length === 0) return { rawBlobId };
  const references = [outgoing.references ?? [], outgoing.messageId ?? []].flat();
  const bccCopies: BccCopy[] = [];
  for (const recipient of hidden) {
    const copy = { ...input, messageId: generateMessageId(fromEmail), references };
    bccCopies.push({ recipient, blobId: await deps.upload(await build([recipient], [], copy)) });
  }
  return { rawBlobId, bccCopies };
}

/** The header block of a raw message without `field`, folded lines included. */
function withoutHeader(block: string, field: string): string {
  return block.replace(new RegExp(`^${field}:[^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*\\r?\\n?`, 'gim'), '');
}

/** The message ids in a header of a raw message's header block. */
function idsIn(block: string, field: string): string[] {
  const value = new RegExp(`^${field}:([^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*)`, 'im').exec(block)?.[1] ?? '';
  return value.match(/<[^<>\s]+>/g) ?? [];
}

/**
 * The messages for the Bcc recipients once more, from the encrypted message
 * in Sent: to send them at another time. Needs the own key unlocked.
 */
export async function rebuildBccCopies(
  raw: Uint8Array,
  fromEmail: string,
  recipients: string[],
  deps: { contacts?: ContactCard[]; upload: (bytes: Uint8Array) => Promise<string> },
): Promise<BccCopy[]> {
  const text = bytesToBinary(raw);
  const end = text.search(/\r?\n\r?\n/);
  const lead = `${text.slice(0, end)}\r\n`;
  const shared = ['Bcc', 'Message-ID', 'References'].reduce(withoutHeader, lead);
  const references = formatHeader('References', [...idsIn(lead, 'References'), ...idsIn(lead, 'Message-ID')].join(' '));
  const headOf = () => `${shared}${formatHeader('Message-ID', `<${generateMessageId(fromEmail)}>`)}\r\n${references}\r\n`;
  const pgp = detectPgp(raw);
  const mode: SecureMode = pgp.kind === 'pgp-mime-encrypted' ? 'pgp' : 'smime';
  const own = ownKeyFor(mode, fromEmail);
  if (!own) throw new SecureSendError('no-own-key', `No key of yours for ${fromEmail}`);
  const { missing } = resolveRecipientKeys(mode, recipients, deps.contacts);
  if (missing.length) throw new SecureSendError('missing-recipients', `No key for ${missing.join(', ')}`, missing);
  const keysOf = (recipient: string) => resolveRecipientKeys(mode, [recipient], deps.contacts).found;

  let build: (recipient: string) => Promise<Uint8Array>;
  if (pgp.kind === 'pgp-mime-encrypted') {
    const record = own as PgpKeyRecord;
    const key = unlockedPgpKey(record.id);
    if (!key) throw new SecureSendError('locked', 'Unlock your PGP key');
    const { data, signature } = await decryptMessage({ armoredMessage: pgp.ciphertext, decryptionKeys: [key], verificationKeysArmored: [] });
    build = async (recipient) => {
      const armored = await encryptBytes({
        data, recipientPublicKeysArmored: [...(keysOf(recipient) as string[]), record.publicKeyArmored], signingKey: signature.status === 'none' ? null : key,
      });
      return binaryToBytes(headOf() + text.slice(end).replace(pgp.ciphertext, () => toCrlf(armored).trimEnd()).replace(/^\r?\n/, ''));
    };
  } else {
    const record = own as SmimeCertRecord;
    const unlocked = unlockedSmimeKey(record.id);
    if (!unlocked) throw new SecureSendError('locked', 'Unlock your S/MIME key');
    const cms = await import('./smime/cms');
    const certificate = base64Decode(record.certificate);
    const { mimeBytes } = await cms.smimeDecrypt(decodeBody(parseEntity(text)), [{ id: record.id, certificate, pkcs8: unlocked.pkcs8 }]);
    build = async (recipient) => {
      const enveloped = await cms.smimeEncrypt(mimeBytes, keysOf(recipient) as Uint8Array[], certificate);
      return binaryToBytes(`${headOf()}\r\n${base64Encode(enveloped)}\r\n`);
    };
  }
  const copies: BccCopy[] = [];
  for (const recipient of recipients) copies.push({ recipient, blobId: await deps.upload(await build(recipient)) });
  return copies;
}
