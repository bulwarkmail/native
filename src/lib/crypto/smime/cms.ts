// CMS for S/MIME (#58): decrypt (EnvelopedData and AuthEnvelopedData),
// verify (opaque and detached), sign (opaque and detached) and encrypt.
// Ports of repos/plugins/smime/src/{smime-decrypt,auth-enveloped,smime-
// verify,smime-sign,smime-encrypt}.js (plugin 1.4.1).
//
// Decryption unwraps the content key itself instead of handing the whole
// structure to pkijs + webcrypto-liner: RSA-OAEP with any of its hashes
// through WebCrypto, RSAES-PKCS1-v1_5 through the native module, and the
// content through WebCrypto (AES-CBC, AES-GCM) or the native module (3DES,
// ChaCha20-Poly1305). That covers what the plugin reads, plus RSA-OAEP with
// SHA-1 in EnvelopedData, which the plugin's pkijs path got wrong.

import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { cbcDecrypt, chacha20Poly1305Decrypt, concatBytes, rsaPkcs1Decrypt, toArrayBuffer, webCrypto } from '../provider';
import { smimeEngine, UnsupportedAlgorithmError } from './engine';
import { extractCertificateInfo, parseCertificateDer } from './certificate';
import { unwrapAgreedKey } from './key-agree';

export { UnsupportedAlgorithmError };

const OID_DATA = '1.2.840.113549.1.7.1';
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_ENVELOPED_DATA = '1.2.840.113549.1.7.3';
export const OID_AUTH_ENVELOPED_DATA = '1.2.840.113549.1.9.16.1.23';

const OID_RSA_ENCRYPTION = '1.2.840.113549.1.1.1';
const OID_RSAES_OAEP = '1.2.840.113549.1.1.7';
const OID_MGF1 = '1.2.840.113549.1.1.8';
const OID_P_SPECIFIED = '1.2.840.113549.1.1.9';

const HASHES: Record<string, string> = {
  '1.3.14.3.2.26': 'SHA-1',
  '2.16.840.1.101.3.4.2.1': 'SHA-256',
  '2.16.840.1.101.3.4.2.2': 'SHA-384',
  '2.16.840.1.101.3.4.2.3': 'SHA-512',
};

const ALGORITHM_NAMES: Record<string, string> = {
  '1.2.840.113549.3.2': 'RC2-CBC',
  '1.3.14.3.2.7': 'DES-CBC',
  '2.16.840.1.101.3.4.1.7': 'AES-128-CCM',
  '2.16.840.1.101.3.4.1.27': 'AES-192-CCM',
  '2.16.840.1.101.3.4.1.47': 'AES-256-CCM',
  '1.2.392.200011.61.1.1.1.2': 'Camellia-128-CBC',
  '1.2.392.200011.61.1.1.1.3': 'Camellia-192-CBC',
  '1.2.392.200011.61.1.1.1.4': 'Camellia-256-CBC',
};

function unsupported(oidOrName: string): UnsupportedAlgorithmError {
  return new UnsupportedAlgorithmError(ALGORITHM_NAMES[oidOrName] || oidOrName);
}

/** The key is there but not unlocked; the UI asks for the passphrase. */
export class SmimeKeyLockedError extends Error {
  constructor() {
    super('S/MIME key is locked. Unlock it to decrypt this message.');
    this.name = 'SmimeKeyLockedError';
  }
}

export class SmimeNoMatchingKeyError extends Error {
  constructor() {
    super('No imported S/MIME key matches any recipient in this encrypted message');
    this.name = 'SmimeNoMatchingKeyError';
  }
}

/** A private key the app holds: its certificate, and the PKCS#8 when unlocked. */
export interface SmimeKeyMaterial {
  id: string;
  certificate: Uint8Array;
  pkcs8?: Uint8Array;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const isContext = (el: unknown, n: number): el is asn1js.Constructed =>
  !!el && (el as asn1js.BaseBlock).idBlock?.tagClass === 3 && (el as asn1js.BaseBlock).idBlock?.tagNumber === n;

function parseContentInfo(der: Uint8Array): pkijs.ContentInfo {
  const asn1 = asn1js.fromBER(toArrayBuffer(der));
  if (asn1.offset === -1) throw new Error('Invalid ASN.1 data - cannot parse CMS structure');
  try {
    return new pkijs.ContentInfo({ schema: asn1.result });
  } catch {
    throw new Error('Invalid ASN.1 data - cannot parse CMS structure');
  }
}

// ── Envelopes ────────────────────────────────────────────────────────

interface Envelope {
  recipientInfos: pkijs.RecipientInfo[];
  encryptedContentInfo: pkijs.EncryptedContentInfo;
  /** AuthEnvelopedData only. */
  mac?: Uint8Array;
  aad?: Uint8Array;
}

/** AuthEnvelopedData (RFC 5083); pkijs has no class for it. */
function parseAuthEnvelopedData(schema: unknown): Envelope {
  const items = schema instanceof asn1js.Sequence ? schema.valueBlock.value : [];
  let i = 0;
  if (!(items[i++] instanceof asn1js.Integer)) throw new Error('Invalid AuthEnvelopedData: no version');
  if (isContext(items[i], 0)) i++; // originatorInfo
  const recipientSet = items[i++];
  if (!(recipientSet instanceof asn1js.Set)) throw new Error('Invalid AuthEnvelopedData: no recipientInfos');
  const recipientInfos = recipientSet.valueBlock.value.map((el) => new pkijs.RecipientInfo({ schema: el }));
  const encryptedContentInfo = new pkijs.EncryptedContentInfo({ schema: items[i++] });
  // The MAC covers the authenticated attributes as DER with the SET OF tag,
  // not the [1] they are sent with (RFC 5083 §2.2).
  let aad: Uint8Array | undefined;
  if (isContext(items[i], 1)) {
    aad = new Uint8Array(items[i++].valueBeforeDecodeView);
    aad[0] = 0x31;
  }
  const mac = items[i++];
  if (!(mac instanceof asn1js.OctetString)) throw new Error('Invalid AuthEnvelopedData: no mac');
  return { recipientInfos, encryptedContentInfo, mac: new Uint8Array(mac.getValue()), aad };
}

function parseEnvelope(cms: Uint8Array): Envelope {
  const ci = parseContentInfo(cms);
  if (ci.contentType === OID_ENVELOPED_DATA) {
    const env = new pkijs.EnvelopedData({ schema: ci.content });
    return { recipientInfos: env.recipientInfos, encryptedContentInfo: env.encryptedContentInfo };
  }
  if (ci.contentType === OID_AUTH_ENVELOPED_DATA) return parseAuthEnvelopedData(ci.content);
  throw new Error(`Unexpected CMS content type: ${ci.contentType}`);
}

function keyTransInfo(ri: pkijs.RecipientInfo): pkijs.KeyTransRecipientInfo | null {
  if (ri instanceof pkijs.KeyTransRecipientInfo) return ri;
  return ri.variant === 1 && ri.value instanceof pkijs.KeyTransRecipientInfo ? ri.value : null;
}

/** One key the message is encrypted to: who it is for, and how that key's PKCS#8 opens the content key. */
interface Recipient {
  rid: unknown;
  unwrap(key: SmimeKeyMaterial, pkcs8: Uint8Array): Promise<Uint8Array>;
}

function recipientsOf(env: Envelope): Recipient[] {
  return env.recipientInfos.flatMap((ri): Recipient[] => {
    const ktri = keyTransInfo(ri);
    if (ktri) return [{ rid: ktri.rid, unwrap: (_key, pkcs8) => unwrapContentKey(ktri, pkcs8) }];
    if (ri.variant !== 2 || !(ri.value instanceof pkijs.KeyAgreeRecipientInfo)) return [];
    const kari = ri.value;
    return kari.recipientEncryptedKeys.encryptedKeys.map((encryptedKey) => {
      // issuerAndSerialNumber, or [0] with a subject key id.
      const { variant, value } = encryptedKey.rid;
      return {
        rid: variant === 2 ? (value as pkijs.RecipientKeyIdentifier).subjectKeyIdentifier : value,
        unwrap: (key, pkcs8) => unwrapAgreedKey(kari, encryptedKey, pkcs8, parseCertificateDer(key.certificate)),
      };
    });
  });
}

/** The certificate's subjectKeyIdentifier extension, or null. */
function subjectKeyIdOf(cert: pkijs.Certificate): Uint8Array | null {
  const ski = cert.extensions?.find((e) => e.extnID === '2.5.29.14');
  const v = ski ? asn1js.fromBER(ski.extnValue.valueBlock.valueHexView) : undefined;
  return v && v.offset !== -1 && v.result instanceof asn1js.OctetString ? new Uint8Array(v.result.valueBlock.valueHexView) : null;
}

function matchesRecipient({ rid }: Recipient, certificate: Uint8Array): boolean {
  try {
    const cert = parseCertificateDer(certificate);
    if (rid instanceof pkijs.IssuerAndSerialNumber) {
      if (!bytesEqual(new Uint8Array(rid.serialNumber.valueBlock.valueHexView), new Uint8Array(cert.serialNumber.valueBlock.valueHexView))) return false;
      return bytesEqual(new Uint8Array(rid.issuer.toSchema().toBER(false)), new Uint8Array(cert.issuer.toSchema().toBER(false)));
    }
    if (rid instanceof asn1js.OctetString) {
      const ski = subjectKeyIdOf(cert);
      return !!ski && bytesEqual(ski, new Uint8Array(rid.valueBlock.valueHexView));
    }
  } catch {
    // unparsable certificate: no match
  }
  return false;
}

/** The ids of the keys an encrypted message is addressed to (for the unlock prompt). */
export function matchingKeyIds(cms: Uint8Array, keys: Pick<SmimeKeyMaterial, 'id' | 'certificate'>[]): string[] {
  const env = parseEnvelope(cms);
  const ids: string[] = [];
  for (const recipient of recipientsOf(env)) {
    for (const k of keys) if (matchesRecipient(recipient, k.certificate) && !ids.includes(k.id)) ids.push(k.id);
  }
  return ids;
}

// RSAES-OAEP-params (RFC 4055): [0] hash, [1] MGF, [2] label source, all
// defaulting to SHA-1 / MGF1-SHA-1 / empty label.
function oaepParams(params: unknown): { hash: string; label?: ArrayBuffer } {
  let hash = 'SHA-1';
  let mgfHash: string | undefined = 'SHA-1';
  let label: ArrayBuffer | undefined;
  const fields = params instanceof asn1js.Sequence ? params.valueBlock.value : [];
  for (const field of fields) {
    const inner = (field as asn1js.Constructed).valueBlock.value[0];
    const alg = new pkijs.AlgorithmIdentifier({ schema: inner });
    if (isContext(field, 0)) {
      const h = HASHES[alg.algorithmId];
      if (!h) throw unsupported(`RSA-OAEP with hash ${alg.algorithmId}`);
      hash = h;
    } else if (isContext(field, 1)) {
      if (alg.algorithmId !== OID_MGF1) throw unsupported(`RSA-OAEP with mask ${alg.algorithmId}`);
      mgfHash = HASHES[new pkijs.AlgorithmIdentifier({ schema: alg.algorithmParams }).algorithmId];
    } else if (isContext(field, 2)) {
      if (alg.algorithmId !== OID_P_SPECIFIED) throw unsupported(`RSA-OAEP with label ${alg.algorithmId}`);
      const value = alg.algorithmParams instanceof asn1js.OctetString ? alg.algorithmParams.getValue() : new ArrayBuffer(0);
      if (value.byteLength > 0) label = value;
    }
  }
  // WebCrypto uses one hash for both.
  if (mgfHash !== hash) throw unsupported(`RSA-OAEP with ${hash} and MGF1-${mgfHash || 'unknown'}`);
  return { hash, label };
}

async function unwrapContentKey(ktri: pkijs.KeyTransRecipientInfo, pkcs8: Uint8Array): Promise<Uint8Array> {
  const { algorithmId, algorithmParams } = ktri.keyEncryptionAlgorithm;
  const encryptedKey = new Uint8Array(ktri.encryptedKey.valueBlock.valueHexView);
  if (algorithmId === OID_RSAES_OAEP) {
    const { hash, label } = oaepParams(algorithmParams);
    const subtle = webCrypto().subtle;
    const key = await subtle.importKey('pkcs8', toArrayBuffer(pkcs8), { name: 'RSA-OAEP', hash }, false, ['decrypt']);
    return new Uint8Array(await subtle.decrypt({ name: 'RSA-OAEP', ...(label ? { label } : {}) }, key, toArrayBuffer(encryptedKey)));
  }
  if (algorithmId === OID_RSA_ENCRYPTION) return rsaPkcs1Decrypt(pkcs8, encryptedKey);
  throw unsupported(algorithmId);
}

// GCMParameters ::= SEQUENCE { aes-nonce OCTET STRING, aes-ICVlen INTEGER DEFAULT 12 }
// pkijs writes a bare OCTET STRING nonce (the webmail plugin's own mail).
function gcmParams(params: unknown): { nonce: ArrayBuffer; tagLength: number } {
  if (params instanceof asn1js.OctetString) return { nonce: params.getValue(), tagLength: 16 };
  const fields = params instanceof asn1js.Sequence ? params.valueBlock.value : [];
  if (!(fields[0] instanceof asn1js.OctetString)) throw new Error('Invalid AES-GCM parameters');
  return { nonce: fields[0].getValue(), tagLength: fields[1] instanceof asn1js.Integer ? fields[1].valueBlock.valueDec : 12 };
}

const AES_CBC = new Set(['2.16.840.1.101.3.4.1.2', '2.16.840.1.101.3.4.1.22', '2.16.840.1.101.3.4.1.42']);
const AES_GCM = new Set(['2.16.840.1.101.3.4.1.6', '2.16.840.1.101.3.4.1.26', '2.16.840.1.101.3.4.1.46']);
const DES_EDE3_CBC = '1.2.840.113549.3.7';
const CHACHA20_POLY1305 = '1.2.840.113549.1.9.16.3.18';

function ivOf(params: unknown): Uint8Array {
  if (!(params instanceof asn1js.OctetString)) throw new Error('Invalid cipher parameters');
  return new Uint8Array(params.getValue());
}

function assertSupportedContent(eci: pkijs.EncryptedContentInfo, authenticated: boolean): void {
  const oid = eci.contentEncryptionAlgorithm.algorithmId;
  const ok = authenticated
    ? AES_GCM.has(oid) || oid === CHACHA20_POLY1305
    : AES_CBC.has(oid) || AES_GCM.has(oid) || oid === DES_EDE3_CBC;
  if (!ok) throw unsupported(oid);
}

async function decryptContent(env: Envelope, cek: Uint8Array): Promise<Uint8Array> {
  const { algorithmId: oid, algorithmParams } = env.encryptedContentInfo.contentEncryptionAlgorithm;
  const ciphertext = new Uint8Array(env.encryptedContentInfo.getEncryptedContent());
  const subtle = webCrypto().subtle;
  if (AES_CBC.has(oid)) {
    const key = await subtle.importKey('raw', toArrayBuffer(cek), { name: 'AES-CBC' }, false, ['decrypt']);
    return new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv: toArrayBuffer(ivOf(algorithmParams)) }, key, toArrayBuffer(ciphertext)));
  }
  if (AES_GCM.has(oid)) {
    const { nonce, tagLength } = gcmParams(algorithmParams);
    // AuthEnvelopedData carries the tag in `mac`; EnvelopedData appends it.
    const sealed = env.mac ? concatBytes(ciphertext, env.mac) : ciphertext;
    if (env.mac && env.mac.byteLength !== tagLength) throw new Error('AES-GCM tag length does not match its parameters');
    const key = await subtle.importKey('raw', toArrayBuffer(cek), { name: 'AES-GCM' }, false, ['decrypt']);
    return new Uint8Array(await subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: (env.mac ? tagLength : 16) * 8, ...(env.aad ? { additionalData: toArrayBuffer(env.aad) } : {}) },
      key,
      toArrayBuffer(sealed),
    ));
  }
  if (oid === DES_EDE3_CBC) return cbcDecrypt('des-ede3-cbc', cek, ivOf(algorithmParams), ciphertext);
  if (oid === CHACHA20_POLY1305) {
    const nonce = ivOf(algorithmParams);
    if (nonce.byteLength !== 12) throw new Error('ChaCha20-Poly1305 nonce must be 12 bytes');
    if (!env.mac || env.mac.byteLength !== 16) throw new Error('ChaCha20-Poly1305 tag must be 16 bytes');
    return chacha20Poly1305Decrypt(cek, nonce, concatBytes(ciphertext, env.mac), env.aad);
  }
  throw unsupported(oid);
}

/**
 * Decrypt CMS EnvelopedData or AuthEnvelopedData with whichever of `keys`
 * it is addressed to. A matching key without its PKCS#8 (locked) raises
 * SmimeKeyLockedError; no matching key raises SmimeNoMatchingKeyError.
 */
export async function smimeDecrypt(cms: Uint8Array, keys: SmimeKeyMaterial[]): Promise<{ mimeBytes: Uint8Array; keyId: string }> {
  const env = parseEnvelope(cms);
  const matches: Array<{ key: SmimeKeyMaterial; recipient: Recipient }> = [];
  for (const recipient of recipientsOf(env)) {
    for (const key of keys) if (matchesRecipient(recipient, key.certificate)) matches.push({ key, recipient });
  }
  if (matches.length === 0) throw new SmimeNoMatchingKeyError();
  assertSupportedContent(env.encryptedContentInfo, !!env.mac);

  let lastError: unknown;
  for (const { key, recipient } of matches) {
    if (!key.pkcs8) continue;
    try {
      const cek = await recipient.unwrap(key, key.pkcs8);
      return { mimeBytes: await decryptContent(env, cek), keyId: key.id };
    } catch (err) {
      if (err instanceof UnsupportedAlgorithmError) throw err;
      lastError = err; // wrong key or a broken message: try the next one
    }
  }
  if (matches.some((m) => !m.key.pkcs8)) throw new SmimeKeyLockedError();
  throw new Error(`Failed to decrypt the message${lastError instanceof Error ? `: ${lastError.message}` : ''}`);
}

// ── Signatures ───────────────────────────────────────────────────────

export interface SmimeSignatureStatus {
  signatureValid: boolean;
  signatureError?: string;
  /** The digest/signature check alone, before certificate dates. */
  cryptoValid: boolean;
  signerEmail?: string;
  signerEmailMatch?: boolean;
  /** Every address the certificate names. */
  signerEmails?: string[];
  selfSigned?: boolean;
  /** The certificate was valid when the message arrived and has expired since. */
  certExpired?: boolean;
  signerFingerprint?: string;
  signerSubject?: string;
  /** The signer's certificate, for the user to trust. */
  signerCertificate?: Uint8Array;
}

function extractSignedData(ci: pkijs.ContentInfo): pkijs.SignedData {
  if (ci.contentType !== OID_SIGNED_DATA) throw new Error(`Unexpected CMS content type: ${ci.contentType}`);
  return new pkijs.SignedData({ schema: ci.content });
}

function extractInnerContent(sd: pkijs.SignedData): Uint8Array {
  const eContent = sd.encapContentInfo?.eContent;
  if (!eContent) throw new Error('No encapsulated content in SignedData');
  // The same bytes pkijs checks the signature over.
  if (eContent instanceof asn1js.OctetString) return new Uint8Array(eContent.getValue());
  throw new Error('Unable to extract content from SignedData');
}

/** The bytes of a SignerIdentifier's subjectKeyIdentifier, the [0] alternative, or null. */
function subjectKeyIdentifier(sid: unknown): Uint8Array | null {
  if (!isContext(sid, 0)) return null;
  const el = sid as asn1js.BaseBlock;
  const block = (el.idBlock.isConstructed ? (el as asn1js.Constructed).valueBlock.value[0]?.valueBlock : el.valueBlock) as { valueHexView?: Uint8Array } | undefined;
  return block?.valueHexView ? new Uint8Array(block.valueHexView) : null;
}

/**
 * The certificate the first SignerInfo names: by issuer and serial number, or
 * by subject key identifier (RFC 5652 §5.3): the SHA-1 of the certificate's
 * public key, or what the certificate's own extension says.
 */
async function extractSignerCertificate(sd: pkijs.SignedData): Promise<pkijs.Certificate | null> {
  if (!sd.signerInfos?.length || !sd.certificates?.length) return null;
  const sid = sd.signerInfos[0].sid;
  if (sid instanceof pkijs.IssuerAndSerialNumber) {
    for (const c of sd.certificates) {
      if (!(c instanceof pkijs.Certificate)) continue;
      if (!bytesEqual(new Uint8Array(sid.serialNumber.valueBlock.valueHexView), new Uint8Array(c.serialNumber.valueBlock.valueHexView))) continue;
      if (bytesEqual(new Uint8Array(sid.issuer.toSchema().toBER(false)), new Uint8Array(c.issuer.toSchema().toBER(false)))) return c;
    }
  } else {
    const keyId = subjectKeyIdentifier(sid);
    for (const c of keyId ? sd.certificates : []) {
      if (!(c instanceof pkijs.Certificate)) continue;
      const digest = await webCrypto().subtle.digest('SHA-1', toArrayBuffer(c.subjectPublicKeyInfo.subjectPublicKey.valueBlock.valueHexView));
      if (keyId && bytesEqual(new Uint8Array(digest), keyId)) return c;
    }
    for (const c of keyId ? sd.certificates : []) {
      if (!(c instanceof pkijs.Certificate)) continue;
      const ski = subjectKeyIdOf(c);
      if (!keyId || !ski || !bytesEqual(ski, keyId)) continue;
      // pkijs knows a key id only as that SHA-1, so it gets the other name.
      sd.signerInfos[0].sid = new pkijs.IssuerAndSerialNumber({ issuer: c.issuer, serialNumber: c.serialNumber });
      return c;
    }
  }
  if (sd.certificates.length === 1 && sd.certificates[0] instanceof pkijs.Certificate) return sd.certificates[0];
  return null;
}

async function verifyStatus(sd: pkijs.SignedData, data: ArrayBuffer | undefined, fromEmail?: string, receivedAt?: string): Promise<SmimeSignatureStatus> {
  const signer = await extractSignerCertificate(sd);
  if (!signer) return { signatureValid: false, cryptoValid: false, signatureError: 'Signer certificate not found in CMS structure' };
  let cryptoValid = false;
  let signatureError: string | undefined;
  // pkijs looks the signer up again by a looser comparison of the names, so
  // it gets only the certificate this status is about.
  const certificates = sd.certificates;
  sd.certificates = [signer];
  try {
    // checkChain:false: the signature is checked cryptographically; whether
    // the user trusts the certificate is secure-message.ts's question.
    cryptoValid = await sd.verify({ signer: 0, checkChain: false, ...(data ? { data } : {}) }, smimeEngine()) as boolean;
  } catch (err) {
    signatureError = err instanceof Error ? err.message : 'Signature verification failed';
  } finally {
    sd.certificates = certificates;
  }
  // The certificate as sent: its fingerprint is the one its owner sees.
  const der = new Uint8Array(signer.toSchema().toBER(false));
  const info = await extractCertificateInfo(signer, der);
  const now = Date.now();
  const expired = now > Date.parse(info.notAfter);
  // The certificate has to be valid when the message arrives, not each time
  // it is opened.
  const expiredOnArrival = expired && !(Date.parse(receivedAt ?? '') <= Date.parse(info.notAfter));
  const certNotYetValid = now < Date.parse(info.notBefore);
  if (!cryptoValid && !signatureError) signatureError = 'Signature does not match the message content';
  if (expiredOnArrival && !signatureError) signatureError = 'Signer certificate has expired';
  if (certNotYetValid && !signatureError) signatureError = 'Signer certificate is not yet valid';
  // Every address the certificate names is the signer's; the one in From is the one to show.
  const from = fromEmail?.trim().toLowerCase();
  const named = from && info.emailAddresses.includes(from) ? from : undefined;
  const signerEmail = named ?? info.emailAddresses[0];
  return {
    signatureValid: cryptoValid && !expiredOnArrival && !certNotYetValid,
    signatureError,
    cryptoValid,
    signerEmail,
    signerEmailMatch: from && signerEmail ? !!named : undefined,
    signerEmails: [...new Set(info.emailAddresses)],
    selfSigned: bytesEqual(new Uint8Array(signer.issuer.toSchema().toBER(false)), new Uint8Array(signer.subject.toSchema().toBER(false))),
    certExpired: expired && !expiredOnArrival,
    signerFingerprint: info.fingerprint,
    signerSubject: info.subject,
    signerCertificate: der,
  };
}

/** Is this CMS a SignedData (sign-then-encrypt nests one)? */
export function isSignedData(cms: Uint8Array): boolean {
  try {
    return parseContentInfo(cms).contentType === OID_SIGNED_DATA;
  } catch {
    return false;
  }
}

/** Verify opaque SignedData and return the content it wraps. `receivedAt` is when the message arrived (now when unknown). */
export async function smimeVerifyOpaque(cms: Uint8Array, fromEmail?: string, receivedAt?: string): Promise<{ mimeBytes: Uint8Array; status: SmimeSignatureStatus }> {
  const sd = extractSignedData(parseContentInfo(cms));
  return { mimeBytes: extractInnerContent(sd), status: await verifyStatus(sd, undefined, fromEmail, receivedAt) };
}

function lfToCrlf(bytes: Uint8Array): Uint8Array | null {
  let bare = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) bare++;
  if (bare === 0) return null;
  const out = new Uint8Array(bytes.length + bare);
  let j = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) out[j++] = 0x0d;
    out[j++] = bytes[i];
  }
  return out;
}

/** Verify a detached signature over the signed entity's exact bytes. */
export async function smimeVerifyDetached(signatureDer: Uint8Array, entity: Uint8Array, fromEmail?: string, receivedAt?: string): Promise<SmimeSignatureStatus> {
  const sd = extractSignedData(parseContentInfo(signatureDer));
  // pkijs prefers embedded content over the data passed in, so a CMS with its
  // own content would vouch for that instead of the part shown.
  if (sd.encapContentInfo?.eContent) throw new Error('Detached signature carries its own content');
  let status = await verifyStatus(sd, toArrayBuffer(entity), fromEmail, receivedAt);
  // A relay may have stripped the CRs: retry in canonical form.
  const canonical = lfToCrlf(entity);
  if (!status.cryptoValid && canonical) {
    const retry = await verifyStatus(sd, toArrayBuffer(canonical), fromEmail, receivedAt);
    if (retry.cryptoValid) status = retry;
  }
  return status;
}

/** SMIMECapabilities: AES-256-CBC, AES-128-CBC, 3DES-CBC. */
function smimeCapabilities(): asn1js.Sequence {
  const cap = (oid: string) => new asn1js.Sequence({ value: [new asn1js.ObjectIdentifier({ value: oid })] });
  return new asn1js.Sequence({ value: [cap('2.16.840.1.101.3.4.1.42'), cap('2.16.840.1.101.3.4.1.2'), cap(DES_EDE3_CBC)] });
}

/** DER sorts a SET OF by encoding; pkijs encodes in array order. */
function derSorted(attributes: pkijs.Attribute[]): pkijs.Attribute[] {
  const enc = (a: pkijs.Attribute) => new Uint8Array(a.toSchema().toBER(false));
  const cmp = (x: Uint8Array, y: Uint8Array) => {
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
    return x.length - y.length;
  };
  return attributes.map((a) => ({ a, der: enc(a) })).sort((p, q) => cmp(p.der, q.der)).map((p) => p.a);
}

function newSignedData(encap: pkijs.EncapsulatedContentInfo, signerCertDer: Uint8Array, chainDer: Uint8Array[], digest: ArrayBuffer): pkijs.SignedData {
  const signerCert = parseCertificateDer(signerCertDer);
  return new pkijs.SignedData({
    version: 1,
    encapContentInfo: encap,
    signerInfos: [
      new pkijs.SignerInfo({
        version: 1,
        sid: new pkijs.IssuerAndSerialNumber({ issuer: signerCert.issuer, serialNumber: signerCert.serialNumber }),
        // Signed attributes (RFC 5652 §11 / RFC 8551 §2.5): Outlook needs a
        // signing time and the digest.
        signedAttrs: new pkijs.SignedAndUnsignedAttributes({
          type: 0,
          attributes: derSorted([
            new pkijs.Attribute({ type: '1.2.840.113549.1.9.3', values: [new asn1js.ObjectIdentifier({ value: OID_DATA })] }),
            new pkijs.Attribute({ type: '1.2.840.113549.1.9.4', values: [new asn1js.OctetString({ valueHex: digest })] }),
            new pkijs.Attribute({ type: '1.2.840.113549.1.9.5', values: [new asn1js.UTCTime({ valueDate: new Date() })] }),
            new pkijs.Attribute({ type: '1.2.840.113549.1.9.15', values: [smimeCapabilities()] }),
          ]),
        }),
      }),
    ],
    certificates: [signerCert, ...chainDer.map(parseCertificateDer)],
  });
}

/**
 * pkijs writes sha256WithRSAEncryption without the NULL parameters, which
 * Windows CryptoAPI rejects; use rsaEncryption + NULL (RFC 5754 §3.2).
 */
function contentInfoDer(sd: pkijs.SignedData): Uint8Array {
  const si = sd.signerInfos[0];
  if (['1.2.840.113549.1.1.11', '1.2.840.113549.1.1.12', '1.2.840.113549.1.1.13', '1.2.840.113549.1.1.5'].includes(si.signatureAlgorithm.algorithmId)) {
    si.signatureAlgorithm = new pkijs.AlgorithmIdentifier({ algorithmId: OID_RSA_ENCRYPTION, algorithmParams: new asn1js.Null() });
  }
  return new Uint8Array(new pkijs.ContentInfo({ contentType: OID_SIGNED_DATA, content: sd.toSchema(true) }).toSchema().toBER(false));
}

async function signingKey(pkcs8: Uint8Array, algorithm: string): Promise<CryptoKey> {
  const subtle = webCrypto().subtle;
  if (algorithm.startsWith('ECDSA')) {
    const curve = algorithm.includes('384') ? 'P-384' : algorithm.includes('521') ? 'P-521' : 'P-256';
    return subtle.importKey('pkcs8', toArrayBuffer(pkcs8), { name: 'ECDSA', namedCurve: curve }, false, ['sign']);
  }
  return subtle.importKey('pkcs8', toArrayBuffer(pkcs8), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

async function sha256(bytes: Uint8Array): Promise<ArrayBuffer> {
  return webCrypto().subtle.digest('SHA-256', toArrayBuffer(bytes));
}

export interface SmimeSigner {
  pkcs8: Uint8Array;
  certificate: Uint8Array;
  chain: Uint8Array[];
  /** "RSA-2048", "ECDSA-P256", ... (certificate.ts extractAlgorithm). */
  algorithm: string;
}

/** Opaque SignedData wrapping `mime` (application/pkcs7-mime; smime-type=signed-data). */
export async function smimeSignOpaque(mime: Uint8Array, signer: SmimeSigner): Promise<Uint8Array> {
  const encap = new pkijs.EncapsulatedContentInfo({ eContentType: OID_DATA });
  // A plain primitive OCTET STRING, as OpenSSL and Outlook write it.
  encap.eContent = new asn1js.OctetString({ valueHex: toArrayBuffer(mime) });
  const sd = newSignedData(encap, signer.certificate, signer.chain, await sha256(mime));
  await sd.sign(await signingKey(signer.pkcs8, signer.algorithm), 0, 'SHA-256', undefined, smimeEngine());
  return contentInfoDer(sd);
}

/** Detached SignedData over a CRLF MIME entity (multipart/signed). */
export async function smimeSignDetached(entity: Uint8Array, signer: SmimeSigner): Promise<Uint8Array> {
  const sd = newSignedData(new pkijs.EncapsulatedContentInfo({ eContentType: OID_DATA }), signer.certificate, signer.chain, await sha256(entity));
  await sd.sign(await signingKey(signer.pkcs8, signer.algorithm), 0, 'SHA-256', toArrayBuffer(entity), smimeEngine());
  return contentInfoDer(sd);
}

/**
 * EnvelopedData to every recipient certificate plus the sender's, so Sent
 * stays readable. RSA-OAEP (SHA-256) key transport like the plugin, but
 * AES-256-CBC content: the plugin's AES-GCM inside EnvelopedData is not
 * standard (RFC 5084 puts GCM in AuthEnvelopedData) and Outlook and
 * Thunderbird can't read it.
 */
export async function smimeEncrypt(mime: Uint8Array, recipientCerts: Uint8Array[], senderCert: Uint8Array): Promise<Uint8Array> {
  const seen = new Set<string>();
  const unique = [...recipientCerts, senderCert].filter((der) => {
    const k = Array.from(der).join(',');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (unique.length === 0) throw new Error('No recipient certificates provided');
  const engine = smimeEngine();
  const env = new pkijs.EnvelopedData();
  for (const der of unique) env.addRecipientByCertificate(parseCertificateDer(der), { oaepHashAlgorithm: 'SHA-256' }, undefined, engine);
  await env.encrypt({ name: 'AES-CBC', length: 256 } as AesKeyAlgorithm, toArrayBuffer(mime), engine);
  return new Uint8Array(new pkijs.ContentInfo({ contentType: OID_ENVELOPED_DATA, content: env.toSchema() }).toSchema().toBER(false));
}

const OID_AES_256_GCM = '2.16.840.1.101.3.4.1.46';
const GCM_TAG_BYTES = 16;

/** Whether the CMS is AuthEnvelopedData, which doesn't open once anyone changed it. */
export function isAuthEnvelopedData(cms: Uint8Array): boolean {
  try {
    return parseContentInfo(cms).contentType === OID_AUTH_ENVELOPED_DATA;
  } catch {
    return false;
  }
}

/**
 * AuthEnvelopedData (RFC 5083) with AES-256-GCM (RFC 5084) to one
 * certificate: what the user keeps for themselves (drafts), as the webmail's
 * S/MIME plugin writes it. pkijs has no class for it, but the recipients are
 * EnvelopedData's: that wraps the content key made here, around an empty
 * content which is dropped.
 */
export async function smimeAuthEncrypt(content: Uint8Array, certificate: Uint8Array): Promise<Uint8Array> {
  const engine = smimeEngine();
  const { subtle } = webCrypto();
  const algorithm = { name: 'AES-GCM', length: 256 };
  const contentKey = await subtle.generateKey(algorithm, true, ['encrypt']) as CryptoKey;
  const nonce = webCrypto().getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: GCM_TAG_BYTES * 8 }, contentKey, toArrayBuffer(content)));

  // The key agreement for a curve makes its own key through the same call.
  const keyEngine = Object.create(engine, {
    generateKey: {
      value: (alg: { name?: string }, ...args: [boolean, KeyUsage[]]) => (alg?.name === 'AES-GCM'
        ? Promise.resolve(contentKey)
        : engine.generateKey(alg as RsaHashedKeyGenParams, ...args)),
    },
  }) as pkijs.CryptoEngine;
  const env = new pkijs.EnvelopedData();
  env.addRecipientByCertificate(parseCertificateDer(certificate), { oaepHashAlgorithm: 'SHA-256' }, undefined, engine);
  await env.encrypt(algorithm as AesKeyAlgorithm, new ArrayBuffer(0), keyEngine);
  // pkijs leaves the key empty when wrapping it failed: nobody could open it.
  const [info] = env.recipientInfos;
  const wrapped = info?.value instanceof pkijs.KeyTransRecipientInfo
    ? info.value.encryptedKey
    : (info?.value as pkijs.KeyAgreeRecipientInfo | undefined)?.recipientEncryptedKeys.encryptedKeys[0]?.encryptedKey;
  if (!wrapped?.valueBlock.valueHexView.byteLength) throw new Error('Could not encrypt to the certificate');

  const contentInfo = new pkijs.EncryptedContentInfo({
    contentType: OID_DATA,
    contentEncryptionAlgorithm: new pkijs.AlgorithmIdentifier({
      algorithmId: OID_AES_256_GCM,
      algorithmParams: new asn1js.Sequence({
        value: [new asn1js.OctetString({ valueHex: toArrayBuffer(nonce) }), new asn1js.Integer({ value: GCM_TAG_BYTES })],
      }),
    }),
    encryptedContent: new asn1js.OctetString({ valueHex: toArrayBuffer(sealed.subarray(0, sealed.byteLength - GCM_TAG_BYTES)) }),
    disableSplit: true,
  });
  const authEnveloped = new asn1js.Sequence({
    value: [
      new asn1js.Integer({ value: 0 }),
      new asn1js.Set({ value: env.recipientInfos.map((r) => r.toSchema()) }),
      contentInfo.toSchema(),
      new asn1js.OctetString({ valueHex: toArrayBuffer(sealed.subarray(sealed.byteLength - GCM_TAG_BYTES)) }),
    ],
  });
  return new Uint8Array(new pkijs.ContentInfo({ contentType: OID_AUTH_ENVELOPED_DATA, content: authEnveloped }).toSchema().toBER(false));
}
