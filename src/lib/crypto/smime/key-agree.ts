// The content key of a KeyAgreeRecipientInfo (RFC 5753), for mail encrypted
// to an elliptic-curve certificate: ephemeral-static ECDH, the ANSI X9.63 KDF
// and AES key wrap. Port of repos/plugins/smime/src/key-agree.js, with the
// key wrap from WebCrypto.
//
// Not pkijs' own path: its ECC-CMS-SharedInfo always carries an entityUInfo,
// empty without a UKM, so the key it derives doesn't match mail from OpenSSL.

import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { concatBytes, toArrayBuffer, webCrypto } from '../provider';
import { UnsupportedAlgorithmError } from './engine';

const OID_EC_PUBLIC_KEY = '1.2.840.10045.2.1';

// dhSinglePass-stdDH and -cofactorDH. The NIST curves have cofactor 1, so
// they are the same.
const KDF_HASHES: Record<string, string> = {
  '1.3.133.16.840.63.0.2': 'SHA-1',
  '1.3.132.1.11.1': 'SHA-256',
  '1.3.132.1.11.2': 'SHA-384',
  '1.3.132.1.11.3': 'SHA-512',
  '1.3.133.16.840.63.0.3': 'SHA-1',
  '1.3.132.1.14.1': 'SHA-256',
  '1.3.132.1.14.2': 'SHA-384',
  '1.3.132.1.14.3': 'SHA-512',
};
const WRAP_BITS: Record<string, number> = {
  '2.16.840.1.101.3.4.1.5': 128,
  '2.16.840.1.101.3.4.1.25': 192,
  '2.16.840.1.101.3.4.1.45': 256,
};
const CURVES: Record<string, { name: string; bits: number }> = {
  '1.2.840.10045.3.1.7': { name: 'P-256', bits: 256 },
  '1.3.132.0.34': { name: 'P-384', bits: 384 },
  '1.3.132.0.35': { name: 'P-521', bits: 528 }, // 521 bits, in whole bytes
};

/**
 * The sender's one-time key as a SubjectPublicKeyInfo. Senders leave the
 * curve out, as RFC 5753 allows: it is the recipient certificate's. A key
 * that names another one can't agree with this certificate.
 */
function originatorSpki(kari: pkijs.KeyAgreeRecipientInfo, curveOid: string): ArrayBuffer {
  if (kari.originator.variant !== 3) throw new UnsupportedAlgorithmError('static ECDH');
  const originator = kari.originator.value as pkijs.OriginatorPublicKey;
  const named = originator.algorithm.algorithmParams;
  if (named instanceof asn1js.ObjectIdentifier && named.valueBlock.toString() !== curveOid) {
    throw new Error('ECDH key on another curve than the certificate');
  }
  const algorithm = new pkijs.AlgorithmIdentifier({
    algorithmId: OID_EC_PUBLIC_KEY,
    algorithmParams: new asn1js.ObjectIdentifier({ value: curveOid }),
  });
  return new asn1js.Sequence({
    value: [algorithm.toSchema(), new asn1js.BitString({ valueHex: toArrayBuffer(originator.publicKey.valueBlock.valueHexView) })],
  }).toBER(false);
}

async function x963Kdf(hash: string, secret: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const blocks: Uint8Array[] = [];
  let have = 0;
  for (let counter = 1; have < bytes; counter++) {
    const input = concatBytes(secret, new Uint8Array([0, 0, 0, counter]), info);
    const block = new Uint8Array(await webCrypto().subtle.digest(hash, toArrayBuffer(input)));
    blocks.push(block);
    have += block.byteLength;
  }
  return concatBytes(...blocks).slice(0, bytes);
}

function sharedInfo(wrapOid: string, wrapBits: number, ukm: asn1js.OctetString | undefined, withNullParams: boolean): Uint8Array {
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0, wrapBits);
  return new Uint8Array(new pkijs.ECCCMSSharedInfo({
    keyInfo: new pkijs.AlgorithmIdentifier({
      algorithmId: wrapOid,
      ...(withNullParams ? { algorithmParams: new asn1js.Null() } : {}),
    }),
    ...(ukm ? { entityUInfo: ukm } : {}),
    suppPubInfo: new asn1js.OctetString({ valueHex: length.buffer }),
  }).toSchema().toBER(false));
}

/** AES key unwrap (RFC 3394); throws when the key encryption key is not the right one. */
async function aesUnwrap(kek: Uint8Array, wrapped: Uint8Array): Promise<Uint8Array> {
  const subtle = webCrypto().subtle;
  const key = await subtle.importKey('raw', toArrayBuffer(kek), 'AES-KW', false, ['unwrapKey']);
  // HMAC takes a key of any length; it only carries the bytes out.
  const carrier = await subtle.unwrapKey('raw', toArrayBuffer(wrapped), key, 'AES-KW', { name: 'HMAC', hash: 'SHA-256' }, true, ['sign']);
  return new Uint8Array(await subtle.exportKey('raw', carrier));
}

/** The content key `encryptedKey` holds for the owner of `certificate`. */
export async function unwrapAgreedKey(
  kari: pkijs.KeyAgreeRecipientInfo,
  encryptedKey: pkijs.RecipientEncryptedKey,
  pkcs8: Uint8Array,
  certificate: pkijs.Certificate,
): Promise<Uint8Array> {
  const { algorithmId, algorithmParams } = kari.keyEncryptionAlgorithm;
  const hash = KDF_HASHES[algorithmId];
  if (!hash) throw new UnsupportedAlgorithmError(`ECDH ${algorithmId}`);
  const wrapOid = new pkijs.AlgorithmIdentifier({ schema: algorithmParams }).algorithmId;
  const wrapBits = WRAP_BITS[wrapOid];
  if (!wrapBits) throw new UnsupportedAlgorithmError(`ECDH with key wrap ${wrapOid}`);
  const curveParams = certificate.subjectPublicKeyInfo.algorithm.algorithmParams;
  const curveOid = curveParams instanceof asn1js.ObjectIdentifier ? curveParams.valueBlock.toString() : '';
  const curve = CURVES[curveOid];
  if (!curve) throw new UnsupportedAlgorithmError(`ECDH on curve ${curveOid || 'unknown'}`);

  const subtle = webCrypto().subtle;
  const ecdh = { name: 'ECDH', namedCurve: curve.name };
  // The import refuses a point off the curve.
  const peer = await subtle.importKey('spki', originatorSpki(kari, curveOid), ecdh, false, []);
  const own = await subtle.importKey('pkcs8', toArrayBuffer(pkcs8), ecdh, false, ['deriveBits']);
  const secret = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: peer }, own, curve.bits));

  const wrapped = new Uint8Array(encryptedKey.encryptedKey.valueBlock.valueHexView);
  const unwrap = async (withNullParams: boolean) =>
    aesUnwrap(await x963Kdf(hash, secret, sharedInfo(wrapOid, wrapBits, kari.ukm, withNullParams), wrapBits / 8), wrapped);
  // RFC 5753 has no parameters here, and some senders write NULL.
  try {
    return await unwrap(false);
  } catch {
    return unwrap(true);
  }
}
