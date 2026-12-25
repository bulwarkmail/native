// PKCS#12 (.p12/.pfx) import for S/MIME (#58). Port of the parsing half of
// repos/plugins/smime/src/pkcs12.js. The app keeps the .p12 itself in
// SecureStore and opens it with its password once per session, so there is
// no second at-rest wrapping here.

import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { toArrayBuffer } from '../provider';
import { smimeEngine } from './engine';
import { extractCertificateInfo, type CertificateInfo } from './certificate';

export interface Pkcs12Contents {
  /** PKCS#8 PrivateKeyInfo DER. */
  pkcs8: Uint8Array;
  certificate: Uint8Array;
  chain: Uint8Array[];
  info: CertificateInfo;
}

export class Pkcs12PasswordError extends Error {
  constructor() {
    super('Wrong password for this certificate file');
    this.name = 'Pkcs12PasswordError';
  }
}

function passwordBuffer(password: string): ArrayBuffer {
  // pkijs expects the password as bytes; it builds the BMPString itself.
  return new TextEncoder().encode(password).slice().buffer;
}

async function withEngine<T>(fn: () => Promise<T>): Promise<T> {
  smimeEngine();
  return fn();
}

interface CertificateBag {
  cert: pkijs.Certificate;
  der: Uint8Array;
  localKeyId?: string;
}

interface KeyBag {
  info: pkijs.PrivateKeyInfo;
  localKeyId?: string;
}

const hex = (bytes: ArrayBuffer | Uint8Array): string => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

const nameOf = (name: pkijs.RelativeDistinguishedNames): string => hex(name.toSchema().toBER(false));

/** The localKeyId a bag carries: a certificate and its key have the same one. */
function localKeyIdOf(bag: pkijs.SafeBag): string | undefined {
  const value: unknown = bag.bagAttributes?.find((a) => a.type === '1.2.840.113549.1.9.21')?.values[0];
  return value instanceof asn1js.OctetString ? hex(value.valueBlock.valueHexView) : undefined;
}

/** Whether the private key is the certificate's; undefined when the key doesn't carry its public half. */
function hasPublicKeyOf(info: pkijs.PrivateKeyInfo, cert: pkijs.Certificate): boolean | undefined {
  const spki = cert.subjectPublicKeyInfo;
  // A certificate may limit its RSA key to PSS or OAEP by the algorithm it names.
  const family = (oid: string) => oid.replace(/^(1\.2\.840\.113549\.1\.1)\.\d+$/, '$1');
  if (family(info.privateKeyAlgorithm.algorithmId) !== family(spki.algorithm.algorithmId)) return false;
  const publicKey = spki.subjectPublicKey.valueBlock.valueHexView;
  const key = info.parsedKey;
  if (key instanceof pkijs.RSAPrivateKey) {
    const rsa = new pkijs.RSAPublicKey({ schema: asn1js.fromBER(toArrayBuffer(publicKey)).result });
    const modulus = (n: asn1js.Integer) => hex(n.valueBlock.valueHexView).replace(/^(00)+/, '');
    return modulus(key.modulus) === modulus(rsa.modulus);
  }
  if (key instanceof pkijs.ECPrivateKey && key.publicKey) return `04${hex(key.publicKey.x)}${hex(key.publicKey.y)}` === hex(publicKey);
  return undefined;
}

function keyOf(certificate: CertificateBag, keys: KeyBag[]): KeyBag | undefined {
  const match = keys.find((k) => hasPublicKeyOf(k.info, certificate.cert));
  if (match) return match;
  const unknown = keys.filter((k) => hasPublicKeyOf(k.info, certificate.cert) === undefined);
  return unknown.find((k) => !!k.localKeyId && k.localKeyId === certificate.localKeyId);
}

/**
 * Open a .p12 with its password: each certificate that has its private key in
 * the file, with that key and the certificates that belong to nobody's key
 * here (the chain).
 */
export async function openPkcs12(p12: Uint8Array, password: string): Promise<Pkcs12Contents[]> {
  const asn1 = asn1js.fromBER(p12.slice().buffer);
  if (asn1.offset === -1) throw new Error('Invalid PKCS#12 file');
  const pfx = new pkijs.PFX({ schema: asn1.result });
  const pass = passwordBuffer(password);

  try {
    await withEngine(() => pfx.parseInternalValues({ password: pass, checkIntegrity: true }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/integrity|password|mac/i.test(msg)) throw new Pkcs12PasswordError();
    throw err;
  }
  const authSafe = pfx.parsedValue?.authenticatedSafe;
  if (!authSafe) throw new Error('PKCS#12 file does not contain an authenticated safe');
  const safeContentsParams = authSafe.safeContents.map((ci) => (ci.contentType === '1.2.840.113549.1.7.6' ? { password: pass } : {}));
  await withEngine(() => authSafe.parseInternalValues({ safeContents: safeContentsParams }));

  const certificates: CertificateBag[] = [];
  const keys: KeyBag[] = [];

  for (const safeContent of authSafe.parsedValue?.safeContents ?? []) {
    const sc = (safeContent as { value?: pkijs.SafeContents }).value;
    if (!sc) continue;
    for (const bag of sc.safeBags) {
      if (bag.bagId === '1.2.840.113549.1.12.10.1.3') {
        const certBag = bag.bagValue as pkijs.CertBag;
        let cert: pkijs.Certificate | null = null;
        let der: Uint8Array | null = null;
        if (certBag.parsedValue instanceof pkijs.Certificate) {
          cert = certBag.parsedValue;
          der = new Uint8Array(cert.toSchema(true).toBER(false));
        } else if (certBag.certId === '1.2.840.113549.1.9.22.1' && certBag.certValue) {
          const bytes = (certBag.certValue as asn1js.OctetString).valueBlock.valueHexView;
          const parsed = asn1js.fromBER(bytes);
          if (parsed.offset !== -1) {
            cert = new pkijs.Certificate({ schema: parsed.result });
            der = new Uint8Array(bytes);
          }
        }
        if (cert && der) certificates.push({ cert, der, localKeyId: localKeyIdOf(bag) });
      } else if (bag.bagId === '1.2.840.113549.1.12.10.1.1') {
        keys.push({ info: bag.bagValue as pkijs.PrivateKeyInfo, localKeyId: localKeyIdOf(bag) });
      } else if (bag.bagId === '1.2.840.113549.1.12.10.1.2') {
        const shrouded = bag.bagValue as pkijs.PKCS8ShroudedKeyBag;
        if (!shrouded.parsedValue) {
          // Protected in pkijs' typings, public in its build (the plugin calls it too).
          const parse = shrouded as unknown as { parseInternalValues(p: { password: ArrayBuffer }): Promise<void> };
          await withEngine(() => parse.parseInternalValues({ password: pass }));
        }
        if (shrouded.parsedValue) keys.push({ info: shrouded.parsedValue, localKeyId: localKeyIdOf(bag) });
      }
    }
  }

  if (certificates.length === 0) throw new Error('No certificate found in PKCS#12 file');
  if (keys.length === 0) throw new Error('No private key found in PKCS#12 file');

  const own = certificates.flatMap((certificate) => {
    const key = keyOf(certificate, keys);
    return key ? [{ certificate, key }] : [];
  });
  // One key that says nothing about the certificates: it belongs to the one
  // that issued none of the others.
  if (own.length === 0 && keys.length === 1) {
    const isIssuer = ({ cert }: CertificateBag) => certificates.some((c) => c.cert !== cert && nameOf(c.cert.issuer) === nameOf(cert.subject));
    const certificate = certificates.find((c) => hasPublicKeyOf(keys[0].info, c.cert) === undefined && !isIssuer(c));
    if (certificate) own.push({ certificate, key: keys[0] });
  }
  if (own.length === 0) throw new Error('The private key in the PKCS#12 file belongs to none of its certificates');
  const chain = certificates.filter((c) => !own.some((o) => o.certificate === c)).map((c) => c.der);
  return Promise.all(own.map(async ({ certificate, key }) => ({
    pkcs8: new Uint8Array(key.info.toSchema().toBER(false)),
    certificate: certificate.der,
    chain,
    info: await extractCertificateInfo(certificate.cert, certificate.der),
  })));
}
