// Drafts of messages marked for encryption (../sealed-draft): what the server
// keeps shows nothing of them, the format is the one of the webmail's S/MIME
// plugin (bulwarkmail/plugins #60), and they open again as they were.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { OutgoingEmail } from '../../../api/email';
import type { ComposeDraftContext } from '../../../navigation/types';
import type { CryptoKeyRecord } from '../../../stores/crypto-keys-store';
import { draftContextFromEmail } from '../../draft-context';
import { openEncryptedDraft } from '../../open-encrypted-draft';
import { base64Decode, base64Encode, utf8 } from '../mime';
import { buildSecureMessage } from '../secure-send';
import { openSecureMessage, secureKindHint, type SecureKeyAccess } from '../secure-message';
import { DraftSealer, sealedText, SealedKeyLockedError, SealedNoKeyError } from '../sealed-draft';
import { isAuthEnvelopedData, smimeDecrypt, smimeEncrypt } from '../smime/cms';
import { hasOpenssl, makePgpKey, makeSmimeCert, openssl, useNodeCrypto, type TestCert } from './helpers';

const FILE = new Uint8Array([1, 2, 3, 250]);
const NOTE = 'Verschlüsselter Entwurf.';
const ME = 'me@example.org';

let pgp: Awaited<ReturnType<typeof makePgpKey>>;
let cert: TestCert;
let curve: TestCert;

beforeAll(async () => {
  useNodeCrypto();
  [pgp, cert, curve] = await Promise.all([makePgpKey(ME), makeSmimeCert(ME), makeSmimeCert(ME, { curve: 'P-256' })]);
}, 60_000);

const pgpRecord = () => ({ kind: 'pgp', id: 'pgp-me', emails: [ME], publicKeyArmored: pgp.publicKey }) as unknown as CryptoKeyRecord;
const smimeRecord = (c = cert) => ({ kind: 'smime', id: 'cert-me', emails: [ME], certificate: base64Encode(c.certificate) }) as unknown as CryptoKeyRecord;
const access = (opts: { locked?: boolean; none?: boolean; cert?: TestCert } = {}): SecureKeyAccess => ({
  pgpDecryptionKeys: () => (opts.locked || opts.none ? [] : [pgp.unlocked]),
  pgpOwnKeys: () => (opts.none ? [] : [{ id: 'pgp-me', publicKeyArmored: pgp.publicKey, unlocked: !opts.locked }]),
  pgpPublicKeys: () => [pgp.publicKey],
  smimeKeys: () => (opts.none ? [] : [{ id: 'cert-me', certificate: (opts.cert ?? cert).certificate, pkcs8: opts.locked ? undefined : (opts.cert ?? cert).pkcs8 }]),
});

const outgoing = (over: Partial<OutgoingEmail> = {}): OutgoingEmail => ({
  from: [{ email: ME }],
  to: [{ email: 'friend@example.org' }],
  bcc: [{ email: 'hidden@example.org' }],
  subject: 'Plans',
  textBody: 'Secret plans — 7f3a',
  htmlBody: '<div>Secret plans — 7f3a <img src="cid:pic@x"></div>',
  attachments: [
    { blobId: 'up-pic', name: 'pic.png', type: 'image/png', size: 4, disposition: 'inline', cid: 'pic@x' },
    { blobId: 'up-file', name: 'plans.pdf', type: 'application/pdf', size: 4, disposition: 'attachment' },
  ],
  ...over,
});

function server() {
  const blobs = new Map<string, Uint8Array>([['up-pic', FILE], ['up-file', FILE]]);
  const deps = {
    fetchBlob: vi.fn(async (blobId: string) => {
      const found = blobs.get(blobId);
      if (!found) throw new Error('blobNotFound');
      return found;
    }),
    upload: vi.fn(async (bytes: Uint8Array) => {
      const blobId = `blob-${blobs.size}`;
      blobs.set(blobId, bytes);
      return { blobId, size: bytes.byteLength };
    }),
  };
  return { blobs, deps };
}

/** The saved draft as Email/get answers for it. */
const fetched = (saved: OutgoingEmail) => draftContextFromEmail({
  id: 'd1', from: saved.from, to: saved.to, bcc: saved.bcc, subject: saved.subject,
  bodyStructure: { type: 'multipart/mixed' },
  textBody: [{ partId: '1', type: 'text/plain' }],
  htmlBody: [{ partId: '1', type: 'text/plain' }],
  bodyValues: { 1: { value: saved.textBody!.replace(/\r\n/g, '\n') } },
  attachments: saved.attachments,
} as never);

const seal = (key: CryptoKeyRecord, deps: ReturnType<typeof server>['deps'], over?: Partial<OutgoingEmail>) => (
  new DraftSealer().seal(outgoing(over), { key, note: NOTE }, deps)
);

describe.each([['smime' as const, smimeRecord], ['pgp' as const, pgpRecord]])('a %s draft', (mode, record) => {
  it('shows the server nothing but subject and recipients, and opens as it was', async () => {
    const { blobs, deps } = server();
    const { sealed } = await seal(record(), deps);
    expect(sealed.htmlBody).toBeUndefined();
    expect(sealed).toMatchObject({ subject: 'Plans', bcc: [{ email: 'hidden@example.org' }] });
    expect(JSON.stringify(sealed)).not.toMatch(/Secret|plans\.pdf|pic\.png|application\/pdf|image\/png/);
    for (const part of sealed.attachments!) expect(Array.from(blobs.get(part.blobId)!).join()).not.toContain(Array.from(FILE).join());

    const draft = fetched(sealed);
    expect(draft.encrypted).toEqual({ kind: 'draft', mode });
    const opened = await openEncryptedDraft(draft, { ...deps, keys: access() });
    expect(opened).toMatchObject({
      id: 'd1',
      textBody: outgoing().textBody,
      htmlBody: outgoing().htmlBody,
      bcc: [{ email: 'hidden@example.org' }],
      secured: { mode, encrypt: true },
    });
    expect(opened.encrypted).toBeUndefined();
    expect(opened.attachments?.map((a) => [a.name, a.type, a.cid, a.disposition])).toEqual([
      ['pic.png', 'image/png', 'pic@x', 'inline'], ['plans.pdf', 'application/pdf', undefined, 'attachment'],
    ]);
    for (const a of opened.attachments!) expect(blobs.get(a.blobId!)).toEqual(FILE);
  });

  it('keeps a plain-text draft plain text', async () => {
    const { deps } = server();
    const { sealed } = await seal(record(), deps, { htmlBody: undefined, attachments: undefined });
    const opened = await openEncryptedDraft(fetched(sealed), { ...deps, keys: access() });
    expect(opened.htmlBody).toBeUndefined();
    expect(opened.textBody).toBe(outgoing().textBody);
  });

  it('asks for the locked key, and says when there is none', async () => {
    const { deps } = server();
    const draft = fetched((await seal(record(), deps)).sealed);
    await expect(openEncryptedDraft(draft, { ...deps, keys: access({ locked: true }) })).rejects.toBeInstanceOf(SealedKeyLockedError);
    await expect(openEncryptedDraft(draft, { ...deps, keys: access({ none: true }) })).rejects.toBeInstanceOf(SealedNoKeyError);
  });
});

describe('the format', () => {
  it('is the one of the webmail plugin: a PEM AuthEnvelopedData with the JSON it reads', async () => {
    const { blobs, deps } = server();
    const { sealed } = await seal(smimeRecord(), deps);
    expect(sealed.textBody).toMatch(/^Verschlüsselter Entwurf\.\r\n\r\n-----BEGIN CMS-----\r\n[\r\nA-Za-z0-9+/=]+\r\n-----END CMS-----\r\n$/);
    const der = base64Decode(sealedText(sealed.textBody)!.armor.replace(/-----[^-]+-----/g, ''));
    expect(isAuthEnvelopedData(der)).toBe(true);
    const key = [{ id: 'k', certificate: cert.certificate, pkcs8: cert.pkcs8 }];
    const content = JSON.parse(new TextDecoder().decode((await smimeDecrypt(der, key)).mimeBytes));
    const names = sealed.attachments!.map((a) => a.name);
    for (const name of names) expect(name).toMatch(/^[0-9a-f-]{36}\.p7m$/);
    expect(sealed.attachments!.map((a) => a.type)).toEqual(['application/pkcs7-mime', 'application/pkcs7-mime']);
    expect(content).toEqual({
      format: 'bulwark-smime-draft',
      text: outgoing().textBody,
      html: outgoing().htmlBody,
      attachments: [
        { part: names[0], name: 'pic.png', type: 'image/png', size: 4, cid: 'pic@x', disposition: 'inline' },
        { part: names[1], name: 'plans.pdf', type: 'application/pdf', size: 4, disposition: 'attachment' },
      ],
    });
    expect((await smimeDecrypt(blobs.get(sealed.attachments![1].blobId)!, key)).mimeBytes).toEqual(FILE);
  });

  it.runIf(hasOpenssl())('opens with OpenSSL, for an RSA certificate and a curve', async () => {
    for (const c of [cert, curve]) {
      const { deps } = server();
      const { sealed } = await seal(smimeRecord(c), deps, { attachments: undefined });
      const out = openssl(
        ['cms', '-decrypt', '-binary', '-inform', 'PEM', '-in', 'draft.txt', '-recip', 'cert.pem', '-inkey', 'key.pem', '-out', 'out'],
        { 'draft.txt': sealed.textBody!, 'cert.pem': c.certPem, 'key.pem': c.keyPem }, 'out',
      );
      expect(JSON.parse(new TextDecoder().decode(out)).text).toBe(outgoing().textBody);
    }
  });

  it('does not open a draft without the tag, or one that was changed', async () => {
    const { deps } = server();
    const armor = (der: Uint8Array) => `${NOTE}\r\n\r\n-----BEGIN CMS-----\r\n${base64Encode(der)}\r\n-----END CMS-----\r\n`;
    const open = (textBody: string) => openEncryptedDraft(fetched(outgoing({ textBody })), { ...deps, keys: access() });
    const json = utf8(JSON.stringify({ format: 'bulwark-smime-draft', text: 'x', html: null, attachments: [] }));
    await expect(open(armor(await smimeEncrypt(json, [], cert.certificate)))).rejects.toThrow('changed');
    const { sealed } = await seal(smimeRecord(), deps, { attachments: undefined });
    const der = base64Decode(sealedText(sealed.textBody)!.armor.replace(/-----[^-]+-----/g, ''));
    der[der.length - 1] ^= 1;
    await expect(open(armor(der))).rejects.toThrow();
  });

  it('leaves a readable draft alone, also one with someone\'s PGP message in it', () => {
    const text = 'Look:\n\n-----BEGIN PGP MESSAGE-----\n\nwcBMA0=\n=abcd\n-----END PGP MESSAGE-----';
    expect(sealedText(text)).toBeNull();
    expect(fetched(outgoing({ textBody: text })).encrypted).toBeUndefined();
  });
});

describe('the versions of a draft', () => {
  const saved = (sealed: OutgoingEmail, version: number) => sealed.attachments!.map((a) => ({ name: a.name, blobId: `v${version}-${a.name}` }));

  it('uploads a file once and takes the part of the saved version after that', async () => {
    const { deps } = server();
    const sealer = new DraftSealer();
    const first = await sealer.seal(outgoing(), { key: smimeRecord(), note: NOTE }, deps);
    sealer.saved(saved(first.sealed, 1));
    const second = await sealer.seal(outgoing({ textBody: 'more' }), { key: smimeRecord(), note: NOTE }, deps);
    expect(deps.upload).toHaveBeenCalledTimes(2);
    expect(second.sealed.attachments!.map((a) => a.blobId)).toEqual(saved(first.sealed, 1).map((a) => a.blobId));
  });

  it('uploads the parts again after a save that failed', async () => {
    const { deps } = server();
    const sealer = new DraftSealer();
    await sealer.seal(outgoing(), { key: smimeRecord(), note: NOTE }, deps);
    sealer.failed();
    await sealer.seal(outgoing(), { key: smimeRecord(), note: NOTE }, deps);
    expect(deps.upload).toHaveBeenCalledTimes(4);
  });

  it('uploads the files again that go with the readable version it replaces', async () => {
    const { blobs, deps } = server();
    const { moved } = await new DraftSealer().seal(outgoing(), { key: pgpRecord(), note: NOTE, replacesPlain: true }, deps);
    expect([...moved.keys()]).toEqual(['up-pic', 'up-file']);
    for (const blobId of moved.values()) expect(blobs.get(blobId)).toEqual(FILE);
  });

  it('keeps the files sendable after their uploads expire, from the encrypted parts', async () => {
    const { blobs, deps } = server();
    let now = 0;
    const sealer = new DraftSealer(() => now);
    const one = outgoing({ attachments: [outgoing().attachments![1]] });
    const { sealed } = await sealer.seal(one, { key: pgpRecord(), note: NOTE }, deps);
    sealer.saved(sealed.attachments! as never);
    const keys = vi.fn(async () => access());
    expect((await sealer.keepUploads(one, deps, keys)).size).toBe(0);
    now = 61 * 60_000;
    blobs.delete('up-file');
    const moved = await sealer.keepUploads(one, deps, keys);
    expect(keys).toHaveBeenCalledWith('pgp');
    expect(blobs.get(moved.get('up-file')!)).toEqual(FILE);
  });
});

describe('an encrypted message back from Sent', () => {
  it('opens for editing with its text, its files and the pictures in the text', async () => {
    const o = outgoing();
    const raw = await buildSecureMessage(
      {
        from: o.from[0], to: o.to, subject: o.subject, textBody: o.textBody, htmlBody: o.htmlBody,
        attachments: o.attachments!.map((a) => ({ filename: a.name, contentType: a.type, content: FILE, cid: a.cid })),
      },
      { mode: 'pgp', sign: true, encrypt: true },
      { pgp: { signingKey: pgp.unlocked, encryptionKeys: [pgp.publicKey] } },
    );
    const { blobs, deps } = server();
    blobs.set('raw', raw);
    const draft = draftContextFromEmail({
      id: 'm1', blobId: 'raw', from: o.from, to: o.to, bcc: o.bcc, bodyStructure: { type: 'multipart/encrypted' }, attachments: [],
    } as never);
    expect(draft.encrypted).toEqual({ kind: 'message', mode: 'pgp', blobId: 'raw' });
    const opened: ComposeDraftContext = await openEncryptedDraft(draft, { ...deps, keys: access() });
    expect(opened.htmlBody).toContain('src="cid:pic@x"');
    expect(opened).toMatchObject({ bcc: o.bcc, secured: { mode: 'pgp', encrypt: true, sign: true } });
    expect(opened.attachments?.map((a) => [a.name, a.cid])).toEqual([['pic.png', 'pic@x'], ['plans.pdf', undefined]]);
  });
});

describe('the reader', () => {
  it('shows the text and the files of an encrypted draft', async () => {
    const { blobs, deps } = server();
    const { sealed } = await seal(smimeRecord(), deps);
    const raw = utf8([
      `From: ${ME}`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '', '--b',
      'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', base64Encode(utf8(sealed.textBody!)),
      ...sealed.attachments!.flatMap((a) => [
        '--b', `Content-Type: ${a.type}; name="${a.name}"`, `Content-Disposition: attachment; filename="${a.name}"`,
        'Content-Transfer-Encoding: base64', '', base64Encode(blobs.get(a.blobId)!),
      ]),
      '--b--', '',
    ].join('\r\n'));
    expect(secureKindHint({ textBody: [{ partId: '1' }], bodyValues: { 1: { value: sealed.textBody } } } as never)).toBe('smime');
    const shown = await openSecureMessage(raw, ME, access());
    expect(shown?.status).toMatchObject({ kind: 'smime', decrypted: true });
    expect(shown?.body?.text).toBe(outgoing().textBody);
    expect(shown?.body?.html).toContain('data:image/png;base64,');
    expect(shown?.attachments.map((a) => a.name)).toEqual(['plans.pdf']);
    expect((await openSecureMessage(raw, ME, access({ locked: true })))?.status.lockedKeyIds).toEqual(['cert-me']);
  });
});
