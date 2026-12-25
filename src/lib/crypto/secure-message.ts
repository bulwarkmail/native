// Reading PGP and S/MIME mail (#58): detect, decrypt, verify, and hand the
// reader a body and a status for the banner. Port of the plugins' render
// hooks: onRenderEmailBody in repos/plugins/bulwark-gpg/src/index.js and
// repos/plugins/smime/src/index.js. The raw message comes from the JMAP blob
// download of the email's blobId (the plugins' host.jmap.fetchBlob).

import type * as OpenPgp from 'openpgp';
import type { BodyPart, Email } from '../../api/types';
import { binaryToBytes, bytesToBinary, decodeBody, findNode, parseEntity, type MimeNode } from './mime';
import {
  detectPgp, decryptMessage, verifyDetached, verifyCleartext, encryptionKeyIds, keyHasId, canonicalSignedBytes,
  extractPublicKeyBlock, inspectKey, keyNamesOnly, PgpArgon2UnsupportedError, type PgpSignatureSummary,
} from './pgp';
import type { SmimeKeyMaterial, SmimeSignatureStatus } from './smime/cms';
import { inlineCidParts } from '../cid-inline';
import { installWindows1252Decoder } from '../single-byte-text-decoder';
import { openSealedDraft, sealedText, SealedKeyLockedError, SealedNoKeyError } from './sealed-draft';

export type SecureKind = 'pgp' | 'smime';
export type SignatureState = 'none' | 'valid' | 'invalid' | 'unknown';

export interface SecureStatus {
  kind: SecureKind;
  encrypted: boolean;
  decrypted: boolean;
  /** S/MIME signed, with the whole content wrapped in the signature: the server lists only smime.p7m. */
  wrapped?: boolean;
  /** Encrypted to a key of ours that is locked: ids of the keys to unlock. */
  lockedKeyIds?: string[];
  signature: SignatureState;
  signerEmail?: string;
  /** The signer's address differs from From. */
  signerMismatch?: boolean;
  /** The signer's key or certificate names no address to compare with From. */
  signerUnnamed?: boolean;
  /** The message has parts or text the signature does not cover. */
  partlySigned?: boolean;
  /**
   * S/MIME: the signature is valid and the user trusts the signer's
   * certificate. The app checks no issuer, so without that trust a valid
   * signature only says that the message was not changed.
   */
  signerVerified?: boolean;
  /** S/MIME: a signer certificate for From the user can trust. */
  offeredCertificate?: OfferedCertificate;
  /** S/MIME: self-signed signer certificate (not checked against a CA). */
  selfSigned?: boolean;
  /** S/MIME: the signer's certificate has expired since the message arrived. */
  certExpired?: boolean;
  /** Why the signature is invalid, or why decryption failed. */
  error?: string;
  /** Encrypted with an algorithm the app can't read (named). */
  unsupportedAlgorithm?: string;
  /** No key of ours can decrypt it. */
  noKey?: boolean;
}

export interface SecureAttachment {
  name: string;
  type: string;
  size: number;
  bytes: Uint8Array;
  /** The Content-ID of a picture the HTML shows; only with `keepCids`. */
  cid?: string;
}

/**
 * A public key in the message for its From address. Never saved on its own:
 * any sender can put a key in a message, so the banner offers it and only
 * the user saves it (keyring savePgpKeyFor).
 */
export interface OfferedPgpKey {
  armored: string;
  fingerprint: string;
  /** The From address, which one of the key's user ids names. */
  email: string;
}

/**
 * The certificate of a valid S/MIME signature by someone the user has not
 * trusted yet. Never saved on its own (keyring trustSignerCertificate).
 */
export interface OfferedCertificate {
  certificate: Uint8Array;
  /** SHA-256, colon-separated hex. */
  fingerprint: string;
  /** Every address it names. */
  emails: string[];
  /** The From address, which is one of them. */
  email: string;
}

/**
 * Header fields the encrypted part carries for the message (RFC 9788 header
 * protection, e.g. Stalwart's encryption gateway), whose outer copies may be
 * obscured: the outer Subject then reads `[...]`. Raw values as in the part.
 */
export interface ProtectedHeaders {
  subject?: string;
  from?: string;
  to?: string;
  cc?: string;
  replyTo?: string;
  date?: string;
}

export interface SecureResult {
  status: SecureStatus;
  /** The decrypted/verified body, or null when there is none to show (locked, failed). */
  body: { html: string | null; text: string | null } | null;
  attachments: SecureAttachment[];
  offeredKey?: OfferedPgpKey;
  /** Present when the decrypted part protects the message's headers. */
  protectedHeaders?: ProtectedHeaders;
}

/** What the reader needs from the key store; injected so tests need no SecureStore. */
export interface SecureKeyAccess {
  /** Unlocked private PGP keys. */
  pgpDecryptionKeys(): OpenPgp.PrivateKey[];
  /** Own PGP keys (unlocked or not): id + armored public key. */
  pgpOwnKeys(): Array<{ id: string; publicKeyArmored: string; unlocked: boolean }>;
  /** Every known PGP public key, to verify signatures. */
  pgpPublicKeys(): string[];
  /** Own S/MIME keys; `pkcs8` set when unlocked. */
  smimeKeys(): SmimeKeyMaterial[];
  /** Did the user import or trust the certificate with this fingerprint? */
  trustsCertificate?(fingerprint: string): boolean;
}

type PartLike = Pick<BodyPart, 'type'> & { subParts?: PartLike[] };

/**
 * Cheap check on the email object (no download): could this be PGP or
 * S/MIME? multipart/encrypted, multipart/signed with a pgp/pkcs7 signature,
 * pkcs7-mime parts, or inline armor in the preview or text body.
 */
export function secureKindHint(email: Pick<Email, 'bodyStructure' | 'attachments' | 'preview' | 'textBody' | 'bodyValues'>): SecureKind | null {
  const types: string[] = [];
  const collect = (part: PartLike | undefined) => {
    if (!part) return;
    if (part.type) types.push(part.type.toLowerCase());
    part.subParts?.forEach(collect);
  };
  collect(email.bodyStructure as PartLike | undefined);
  (email.attachments ?? []).forEach((a) => types.push((a.type || '').toLowerCase()));
  if (types.some((t) => t.includes('pkcs7-mime') || t.includes('pkcs7-signature'))) return 'smime';
  if (types.some((t) => t === 'multipart/encrypted' || t === 'application/pgp-encrypted' || t === 'application/pgp-signature')) return 'pgp';
  const text = [
    email.preview ?? '',
    ...((email.textBody ?? []).map((p) => (p.partId ? email.bodyValues?.[p.partId]?.value ?? '' : ''))),
  ].join('\n');
  if (/-----BEGIN PGP (MESSAGE|SIGNED MESSAGE)-----/.test(text)) return 'pgp';
  if (/-----BEGIN CMS-----/.test(text)) return 'smime';
  return null;
}

/** Fields a MIME entity's or a message's header block has and a line of text hardly starts with. */
const MIME_FIELD = /^(content-[a-z-]+|mime-version|message-id|hp-outer):/im;

/**
 * Whether a payload starts with a MIME header block rather than plain text,
 * whose first lines may read like header fields too ("Note: ..."). The whole block is checked, however long: with header protection
 * (RFC 9788, Stalwart's encryption at rest) the encrypted part carries every
 * protected header plus an HP-Outer copy of each, often well over 512 bytes.
 */
function looksLikeMime(bytes: Uint8Array): boolean {
  const head = bytesToBinary(bytes.subarray(0, 64 * 1024));
  if (/^content-type:/i.test(head)) return true;
  const end = head.search(/\r?\n\r?\n/);
  if (end <= 0) return false;
  const block = head.slice(0, end);
  return MIME_FIELD.test(block) && block
    .split(/\r?\n/)
    .every((line, i) => /^[A-Za-z][A-Za-z0-9-]*:/.test(line) || (i > 0 && /^[ \t]/.test(line)));
}

/** The value of `name` in a raw header block (unfolded), or undefined. */
function headerValue(headerBlock: string, name: string): string | undefined {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const re = new RegExp(`^${name}:[ \\t]*(.*)$`, 'im');
  return re.exec(unfolded)?.[1]?.trim();
}

function headerBlockOf(bytes: Uint8Array): string {
  const head = bytesToBinary(bytes.subarray(0, 64 * 1024));
  const end = head.search(/\r?\n\r?\n/);
  return end < 0 ? head : head.slice(0, end);
}

/** The message's own (outer) Subject, raw. */
function outerSubjectOf(raw: Uint8Array): string | undefined {
  return headerValue(headerBlockOf(raw), 'Subject');
}

/** The outer Subject when the sender obscured it (`[...]`, RFC 9788 §4.2). */
const OBSCURED_SUBJECT = /^\[\.\.\.\]$/;

/**
 * RFC 9788: the decrypted part's own header fields are the message's when
 * its Content-Type has `hp=` or the outer Subject is obscured.
 */
function protectedHeadersOf(payload: Uint8Array, outerSubject: string | undefined): ProtectedHeaders | undefined {
  const block = headerBlockOf(payload);
  const contentType = headerValue(block, 'Content-Type') ?? '';
  const hp = /;\s*hp\s*=\s*"?(cipher|clear)"?/i.test(contentType);
  if (!hp && !(outerSubject && OBSCURED_SUBJECT.test(outerSubject.trim()))) return undefined;
  const out: ProtectedHeaders = {};
  const fields: Array<[keyof ProtectedHeaders, string]> = [
    ['subject', 'Subject'], ['from', 'From'], ['to', 'To'], ['cc', 'Cc'], ['replyTo', 'Reply-To'], ['date', 'Date'],
  ];
  for (const [key, name] of fields) {
    const value = headerValue(block, name);
    if (value !== undefined) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Takes out the legacy display element a sender with header protection puts
 * in its text parts for clients without it (RFC 9788 §4.5.3; Stalwart
 * crates/crypto/src/mime/legacy.rs): a "Subject: …" block and a blank line
 * at the top of the text, a `header-protection-legacy-display` div in HTML.
 * Only parts marked `hp-legacy-display=1` carry one.
 */
function withoutLegacyDisplay(body: { html: string | null; text: string | null }, payload: Uint8Array): { html: string | null; text: string | null } {
  if (!/hp-legacy-display\s*=\s*"?1/i.test(bytesToBinary(payload))) return body;
  const text = body.text?.replace(/^(?:[A-Za-z][A-Za-z0-9-]*:[^\r\n]*\r?\n)+\r?\n/, '') ?? null;
  let { html } = body;
  const from = html?.search(/<div class="header-protection-legacy-display">/i) ?? -1;
  const to = html && from >= 0 ? html.slice(from).search(/<\/div>/i) : -1;
  if (html && to >= 0) html = html.slice(0, from) + html.slice(from + to + '</div>'.length).trimStart();
  return { html, text };
}

/** A decrypted payload: a MIME entity, or (inline PGP) plain text. */
async function renderPayload(
  bytes: Uint8Array,
  outerSubject?: string,
  keepCids = false,
): Promise<{ body: SecureResult['body']; attachments: SecureAttachment[]; protectedHeaders?: ProtectedHeaders }> {
  if (!looksLikeMime(bytes)) {
    return { body: { html: null, text: new TextDecoder('utf-8', { fatal: false }).decode(bytes) }, attachments: [] };
  }
  installWindows1252Decoder();
  const { default: PostalMime } = await import('postal-mime');
  const parsed = await PostalMime.parse(bytes, { attachmentEncoding: 'arraybuffer' });
  const parts = (parsed.attachments ?? []).map((att) => ({
    ...att,
    data: typeof att.content === 'string' ? new TextEncoder().encode(att.content) : new Uint8Array(att.content as ArrayBuffer),
  }));
  const inlined = keepCids ? { html: parsed.html ?? '', embedded: new Set<unknown>() } : inlineCidParts(
    parsed.html ?? '',
    parts,
    ({ data, mimeType }) => `data:${mimeType || 'application/octet-stream'};base64,${btoa(bytesToBinary(data))}`,
  );
  const html = inlined.html || null;
  const attachments: SecureAttachment[] = [];
  for (const att of parts) {
    if (inlined.embedded.has(att) && att.disposition === 'inline') continue;
    const { data } = att;
    attachments.push({ name: att.filename || 'attachment', type: att.mimeType || 'application/octet-stream', size: data.byteLength, bytes: data, ...(keepCids && att.contentId ? { cid: att.contentId.replace(/^<+|>+$/g, '') } : {}) });
  }
  let text = parsed.text ?? null;
  // Non-MIME content signed or encrypted by OpenSSL and older clients:
  // never show a blank message.
  if (!html && !(text && text.trim()) && attachments.length === 0) {
    text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).trim();
  }
  const protectedHeaders = protectedHeadersOf(bytes, outerSubject);
  if (!protectedHeaders) return { body: { html, text }, attachments };
  // The subject as decoded (encoded words and all); the others stay raw.
  if (protectedHeaders.subject !== undefined && typeof parsed.subject === 'string') protectedHeaders.subject = parsed.subject;
  return { body: withoutLegacyDisplay({ html, text }, bytes), attachments, protectedHeaders };
}

function applyPgpSignature(status: SecureStatus, sig: PgpSignatureSummary, fromEmail?: string): void {
  status.signature = sig.status;
  if (sig.signerEmail) {
    const from = fromEmail?.trim().toLowerCase();
    const isSender = !!from && !!sig.signerEmails?.includes(from);
    status.signerEmail = isSender ? from : sig.signerEmail;
    if (sig.status === 'valid' && !isSender) status.signerMismatch = true;
  } else if (sig.status === 'valid') {
    status.signerUnnamed = true;
  }
  if (sig.status === 'invalid' && sig.error) status.error = sig.error;
}

async function openPgp(raw: Uint8Array, fromEmail: string | undefined, keys: SecureKeyAccess, keepCids?: boolean): Promise<SecureResult | null> {
  const info = detectPgp(raw);
  if (info.kind === 'none') return null;
  const status: SecureStatus = { kind: 'pgp', encrypted: false, decrypted: false, signature: 'none' };
  if (!info.whole) status.partlySigned = true;
  const verificationKeys = keys.pgpPublicKeys();
  try {
    if (info.kind === 'pgp-mime-encrypted' || info.kind === 'inline-encrypted') {
      status.encrypted = true;
      const decryptionKeys = keys.pgpDecryptionKeys();
      const ids = await encryptionKeyIds(info.ciphertext);
      const own = keys.pgpOwnKeys();
      const addressed: typeof own = [];
      for (const k of own) if (await keyHasId(k.publicKeyArmored, ids)) addressed.push(k);
      if (addressed.length === 0) {
        status.noKey = true;
        status.error = 'No PGP key of yours can decrypt this message';
        return { status, body: null, attachments: [] };
      }
      if (!addressed.some((k) => k.unlocked) || decryptionKeys.length === 0) {
        status.lockedKeyIds = addressed.map((k) => k.id);
        return { status, body: null, attachments: [] };
      }
      const dec = await decryptMessage({ armoredMessage: info.ciphertext, decryptionKeys, verificationKeysArmored: verificationKeys });
      status.decrypted = true;
      // PGP/MIME may sign the inner entity again (multipart/signed inside).
      let payload = dec.data;
      let sig = dec.signature;
      if (sig.status === 'none') {
        const inner = detectPgp(dec.data);
        if (inner.kind === 'pgp-mime-signed') {
          sig = await verifySignedPart(inner.signedBytes, inner.signature, verificationKeys);
          if (inner.whole) payload = inner.signedBytes;
          else status.partlySigned = true;
        }
      }
      applyPgpSignature(status, sig, fromEmail);
      const rendered = await renderPayload(payload, outerSubjectOf(raw), keepCids);
      return withOfferedKey({ status, ...rendered }, rendered.body?.text, fromEmail);
    }
    if (info.kind === 'pgp-mime-signed') {
      applyPgpSignature(status, await verifySignedPart(info.signedBytes, info.signature, verificationKeys), fromEmail);
      // The message's own body also has what is beside the signed part.
      if (!info.whole) return { status, body: null, attachments: [] };
      return { status, ...(await renderPayload(info.signedBytes, outerSubjectOf(raw))) };
    }
    // inline-signed
    const v = await verifyCleartext({ cleartext: info.cleartext, verificationKeysArmored: verificationKeys });
    applyPgpSignature(status, v.signature, fromEmail);
    return withOfferedKey({ status, body: { html: null, text: v.text }, attachments: [] }, v.text, fromEmail);
  } catch (err) {
    status.error = err instanceof PgpArgon2UnsupportedError ? err.message : err instanceof Error ? err.message : String(err);
    if (status.encrypted) status.decrypted = false;
    else if (status.signature === 'none') status.signature = 'invalid';
    return { status, body: null, attachments: [] };
  }
}

async function verifySignedPart(signed: Uint8Array, signature: string, verificationKeys: string[]): Promise<PgpSignatureSummary> {
  const first = await verifyDetached({ data: signed, armoredSignature: signature, verificationKeysArmored: verificationKeys });
  if (first.status !== 'invalid') return first;
  // A relay that dropped the CRs: check the canonical form too.
  const canonical = canonicalSignedBytes(signed);
  if (canonical.length === signed.length) return first;
  const retry = await verifyDetached({ data: canonical, armoredSignature: signature, verificationKeysArmored: verificationKeys });
  return retry.status === 'valid' ? retry : first;
}

/**
 * Offers a public key the text carries, only when one of its user ids is the
 * From address and the signature (if any) did not fail. Nothing is stored
 * here: the webmail's bulwark-gpg plugin imports keys only from its
 * settings, and a key that arrived in a message would otherwise be used to
 * verify and encrypt for whatever address it claims.
 */
async function withOfferedKey(result: SecureResult, text: string | null | undefined, fromEmail: string | undefined): Promise<SecureResult> {
  const from = fromEmail?.trim().toLowerCase();
  if (!from || result.status.signature === 'invalid') return result;
  const block = extractPublicKeyBlock(text ?? '');
  if (!block) return result;
  try {
    const info = await inspectKey(block);
    if (info.isPrivate) return result;
    if (!keyNamesOnly(info, from)) return result;
    return { ...result, offeredKey: { armored: info.publicKeyArmored, fingerprint: info.fingerprint.toLowerCase(), email: from } };
  } catch {
    // a broken embedded key: nothing to offer
    return result;
  }
}

/** An address that reads in the trust dialog as what it is: no spaces, line breaks or invisible characters. */
const PLAIN_ADDRESS = /^[\x21-\x7e]+@[\x21-\x7e]+$/;

function applySmimeSignature(status: SecureStatus, sig: SmimeSignatureStatus, fromEmail: string | undefined, keys: SecureKeyAccess): void {
  status.signature = sig.signatureValid ? 'valid' : 'invalid';
  status.signerEmail = sig.signerEmail;
  status.selfSigned = sig.selfSigned;
  if (sig.certExpired) status.certExpired = true;
  const { signerFingerprint: fingerprint, signerCertificate: certificate, signerEmails: emails = [] } = sig;
  const from = fromEmail?.trim().toLowerCase();
  if (sig.signatureValid && fingerprint && certificate) {
    status.signerVerified = keys.trustsCertificate?.(fingerprint) ?? false;
    if (!status.signerVerified && from && emails.includes(from) && emails.every((e) => PLAIN_ADDRESS.test(e))) status.offeredCertificate = { certificate, fingerprint, emails, email: from };
  }
  if (sig.signerEmailMatch === false || (sig.signatureValid && !from && emails.length > 0)) status.signerMismatch = true;
  if (sig.signatureValid && emails.length === 0) status.signerUnnamed = true;
  if (!sig.signatureValid && sig.signatureError) status.error = sig.signatureError;
}

async function openSmime(raw: Uint8Array, fromEmail: string | undefined, keys: SecureKeyAccess, receivedAt?: string, keepCids?: boolean): Promise<SecureResult | null> {
  const root = parseEntity(bytesToBinary(raw));
  const isDetached = (n: MimeNode) => n.type === 'multipart/signed' && /pkcs7-signature/i.test(n.params.protocol || '');
  const isOpaque = (n: MimeNode) => n.type === 'application/pkcs7-mime' || n.type === 'application/x-pkcs7-mime';
  const node = findNode(root, (n) => isDetached(n) || isOpaque(n));
  if (!node) return null;

  const cms = await import('./smime/cms');
  const status: SecureStatus = { kind: 'smime', encrypted: false, decrypted: false, signature: 'none' };
  if (node !== root || (isDetached(node) && node.children.length !== 2)) status.partlySigned = true;
  try {
    if (isDetached(node)) {
      const sigPart = node.children.find((c) => /^application\/(x-)?pkcs7-signature$/.test(c.type));
      const signed = node.children[0];
      if (!sigPart || !signed || signed === sigPart) {
        status.signature = 'invalid';
        status.error = 'Malformed multipart/signed message';
        return { status, body: null, attachments: [] };
      }
      const entity = binaryToBytes(signed.raw);
      const sig = await cms.smimeVerifyDetached(decodeBody(sigPart), entity, fromEmail, receivedAt);
      applySmimeSignature(status, sig, fromEmail, keys);
      // The message's own body also has what is beside the signed part.
      if (status.partlySigned) return { status, body: null, attachments: [] };
      return { status, ...(await renderPayload(entity, outerSubjectOf(raw))) };
    }

    const der = decodeBody(node);
    if (cms.isSignedData(der)) {
      const v = await cms.smimeVerifyOpaque(der, fromEmail, receivedAt);
      status.wrapped = true;
      applySmimeSignature(status, v.status, fromEmail, keys);
      return { status, ...(await renderPayload(v.mimeBytes, outerSubjectOf(raw), keepCids)) };
    }

    status.encrypted = true;
    const material = keys.smimeKeys();
    let decrypted: Uint8Array;
    try {
      decrypted = (await cms.smimeDecrypt(der, material)).mimeBytes;
    } catch (err) {
      if (err instanceof cms.SmimeKeyLockedError) {
        status.lockedKeyIds = cms.matchingKeyIds(der, material).filter((id) => !material.find((m) => m.id === id)?.pkcs8);
        return { status, body: null, attachments: [] };
      }
      if (err instanceof cms.SmimeNoMatchingKeyError) {
        status.noKey = true;
        status.error = err.message;
        return { status, body: null, attachments: [] };
      }
      if (err instanceof cms.UnsupportedAlgorithmError) {
        status.unsupportedAlgorithm = err.algorithm;
        status.error = err.message;
        return { status, body: null, attachments: [] };
      }
      throw err;
    }
    status.decrypted = true;

    // Sign-then-encrypt: the decrypted content is a signed CMS, nested as a
    // MIME entity (RFC 8551, Thunderbird/Outlook) or, rarely, raw DER.
    let payload = decrypted;
    const inner = parseEntity(bytesToBinary(decrypted.subarray(0, Math.min(decrypted.length, 1 << 20))));
    const innerSigned = inner.type === 'application/pkcs7-mime' || inner.type === 'application/x-pkcs7-mime'
      ? decodeBody(parseEntity(bytesToBinary(decrypted)))
      : decrypted[0] === 0x30 ? decrypted : null;
    if (innerSigned && cms.isSignedData(innerSigned)) {
      const v = await cms.smimeVerifyOpaque(innerSigned, fromEmail, receivedAt);
      applySmimeSignature(status, v.status, fromEmail, keys);
      payload = v.mimeBytes;
    } else if (inner.type === 'multipart/signed' && /pkcs7-signature/i.test(inner.params.protocol || '')) {
      const full = parseEntity(bytesToBinary(decrypted));
      const sigPart = full.children.find((c) => /^application\/(x-)?pkcs7-signature$/.test(c.type));
      const signed = full.children[0];
      if (sigPart && signed) {
        const entity = binaryToBytes(signed.raw);
        const sig = await cms.smimeVerifyDetached(decodeBody(sigPart), entity, fromEmail, receivedAt);
        applySmimeSignature(status, sig, fromEmail, keys);
        if (full.children.length === 2) payload = entity;
        else status.partlySigned = true;
      }
    }
    return { status, ...(await renderPayload(payload, outerSubjectOf(raw), keepCids)) };
  } catch (err) {
    status.error = err instanceof Error ? err.message : String(err);
    if (!status.encrypted && status.signature === 'none') status.signature = 'invalid';
    return { status, body: null, attachments: [] };
  }
}

/** Whether the server lists parts beside the signed or encrypted one, whose files the reader shows. */
function hasPartsBeside(structure: PartLike | undefined): boolean {
  const parts = structure?.subParts?.length ?? 0;
  return parts > 0 && !(parts === 2 && /^multipart\/(signed|encrypted)$/i.test(structure?.type ?? ''));
}

/** One of the user's own encrypted drafts, as the reader shows it; null for any other message. */
async function openOwnDraft(raw: Uint8Array, keys: SecureKeyAccess): Promise<SecureResult | null> {
  const root = parseEntity(bytesToBinary(raw));
  const textPart = findNode(root, (n) => n.type === 'text/plain');
  const sealed = textPart ? sealedText(bytesToBinary(decodeBody(textPart))) : null;
  if (!sealed) return null;
  const status: SecureStatus = { kind: sealed.mode, encrypted: true, decrypted: false, signature: 'none' };
  try {
    const { text, html, files } = await openSealedDraft(sealed, keys, async (name) => {
      const part = findNode(root, (n) => n.params.name === name || !!n.headers['content-disposition']?.includes(name));
      if (!part) throw new Error('A file of the draft is missing');
      return decodeBody(part);
    });
    status.decrypted = true;
    const inlined = inlineCidParts(
      html ?? '', files.map((f) => ({ ...f, contentId: f.cid, mimeType: f.type })),
      ({ bytes, mimeType }) => `data:${mimeType || 'application/octet-stream'};base64,${btoa(bytesToBinary(bytes))}`,
    );
    return {
      status,
      body: { html: inlined.html || null, text },
      attachments: files.filter((f) => f.disposition !== 'inline')
        .map((f) => ({ name: f.name, type: f.type || 'application/octet-stream', size: f.bytes.byteLength, bytes: f.bytes })),
    };
  } catch (err) {
    if (err instanceof SealedKeyLockedError) status.lockedKeyIds = err.keyIds;
    else {
      if (err instanceof SealedNoKeyError) status.noKey = true;
      status.error = err instanceof Error ? err.message : String(err);
    }
    return { status, body: null, attachments: [] };
  }
}

/**
 * Open a raw message: PGP or S/MIME result, or null for an ordinary message.
 * `receivedAt` is when it arrived, `structure` its parts as the server reads
 * them. `keepCids` leaves the pictures in the HTML as `cid:` references with
 * their parts among the attachments, for the composer.
 */
export async function openSecureMessage(
  raw: Uint8Array, fromEmail: string | undefined, keys: SecureKeyAccess, receivedAt?: string, structure?: BodyPart, keepCids?: boolean,
): Promise<SecureResult | null> {
  const draft = await openOwnDraft(raw, keys);
  if (draft) return draft;
  const result = (await openPgp(raw, fromEmail, keys, keepCids)) ?? (await openSmime(raw, fromEmail, keys, receivedAt, keepCids));
  if (result && result.status.signature !== 'none' && hasPartsBeside(structure as PartLike | undefined)) result.status.partlySigned = true;
  return result;
}
