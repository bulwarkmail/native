// Signing / encrypting from the composer (#58): recipient keys come from the
// stored keys or a contact card, a missing key stops the send, and the
// uploaded message carries the attachments and the composer's options.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareSecureSend, rebuildBccCopies, resolveRecipientKeys, SecureSendError, splitEncryptedRecipients } from '../compose-secure';
import { importCertificate, importPgpKey, importPkcs12File, lockAll } from '../keyring';
import { base64Decode, bytesToBinary } from '../mime';
import { detectPgp, encryptionKeyIds } from '../pgp';
import { matchingKeyIds } from '../smime/cms';
import { openSecureMessage } from '../secure-message';
import { useCryptoKeysStore } from '../../../stores/crypto-keys-store';
import type { ContactCard } from '../../../api/types';
import type { OutgoingEmail } from '../../../api/email';
import { makePgpKey, makePkcs12, makeSmimeCert, useNodeCrypto, type TestCert } from './helpers';

const secure = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  setItemAsync: vi.fn(async (k: string, v: string) => { secure.set(k, v); }),
  getItemAsync: vi.fn(async (k: string) => secure.get(k) ?? null),
  deleteItemAsync: vi.fn(async (k: string) => { secure.delete(k); }),
}));

let me: Awaited<ReturnType<typeof makePgpKey>>;
let friend: Awaited<ReturnType<typeof makePgpKey>>;

beforeAll(async () => {
  useNodeCrypto();
  me = await makePgpKey('me@example.org');
  friend = await makePgpKey('friend@example.org');
}, 60_000);

beforeEach(() => {
  secure.clear();
  lockAll();
  useCryptoKeysStore.setState({ keys: [] });
});

const outgoing = (bcc: string[] = []): OutgoingEmail => ({
  from: [{ name: 'Me', email: 'me@example.org' }],
  to: [{ email: 'friend@example.org' }],
  bcc: bcc.map((email) => ({ email })),
  subject: 'Encrypted with attachment',
  textBody: 'see attached',
  htmlBody: '<p>see attached</p>',
  attachments: [{ blobId: 'b1', name: 'report.pdf', type: 'application/pdf', size: 3, disposition: 'attachment' }],
  priority: 'high',
  requestReadReceipt: true,
});

const contactWithKey = (armored: string): ContactCard => ({
  id: 'c1',
  emails: { e1: { address: 'Friend@Example.org' } },
  cryptoKeys: { k1: { uri: `data:application/pgp-keys;base64,${Buffer.from(armored).toString('base64')}` } },
} as unknown as ContactCard);

describe('recipient keys', () => {
  it('finds a key in a contact card when none is stored, and names recipients without one', async () => {
    expect(resolveRecipientKeys('pgp', ['friend@example.org']).missing).toEqual(['friend@example.org']);
    const r = resolveRecipientKeys('pgp', ['friend@example.org', 'stranger@example.org'], [contactWithKey(friend.publicKey)]);
    expect(r.missing).toEqual(['stranger@example.org']);
    expect(r.found).toEqual([friend.publicKey]);
  });
});

describe('prepareSecureSend', () => {
  it('uploads a signed and encrypted PGP/MIME message the recipient can read, attachment and headers included', async () => {
    await importPgpKey(me.privateKey, me.passphrase);
    await importPgpKey(friend.publicKey);
    let uploaded: Uint8Array | null = null;
    const prepared = await prepareSecureSend(outgoing(), { mode: 'pgp', sign: true, encrypt: true }, {
      fetchBlob: async () => new Uint8Array([1, 2, 3]),
      upload: async (bytes) => {
        uploaded = bytes;
        return 'raw-blob';
      },
    });
    expect(prepared).toEqual({ rawBlobId: 'raw-blob' });
    const text = new TextDecoder().decode(uploaded!);
    expect(text).toMatch(/^X-Priority: 1 \(Highest\)$/m);
    expect(text).toMatch(/^Disposition-Notification-To: me@example.org$/m);
    expect(text).toMatch(/^From: "Me" <me@example.org>$/m);

    const res = await openSecureMessage(uploaded!, 'me@example.org', {
      pgpDecryptionKeys: () => [friend.unlocked],
      pgpOwnKeys: () => [{ id: 'friend', publicKeyArmored: friend.publicKey, unlocked: true }],
      pgpPublicKeys: () => [me.publicKey],
      smimeKeys: () => [],
    });
    expect(res?.status).toMatchObject({ decrypted: true, signature: 'valid', signerEmail: 'me@example.org' });
    expect(res?.attachments.map((a) => [a.name, Array.from(a.bytes)])).toEqual([['report.pdf', [1, 2, 3]]]);
  }, 60_000);

  it('quotes a Reply-To name with a comma so it stays one address', async () => {
    await importPgpKey(me.privateKey, me.passphrase);
    let uploaded: Uint8Array | null = null;
    const msg = { ...outgoing(), replyTo: [{ name: 'Support, ACME', email: 'help@acme.com' }] };
    await prepareSecureSend(msg, { mode: 'pgp', sign: true, encrypt: false }, {
      fetchBlob: async () => new Uint8Array([1]),
      upload: async (bytes) => { uploaded = bytes; return 'x'; },
    });
    const text = new TextDecoder().decode(uploaded!);
    expect(text).toMatch(/^Reply-To: "Support, ACME" <help@acme.com>$/m);
  }, 60_000);

  it('stops when a recipient has no key, or when the signing key is locked', async () => {
    await importPgpKey(me.privateKey, me.passphrase);
    const deps = { fetchBlob: async () => new Uint8Array(), upload: async () => 'x' };
    await expect(prepareSecureSend(outgoing(), { mode: 'pgp', sign: false, encrypt: true }, deps))
      .rejects.toMatchObject({ code: 'missing-recipients', detail: ['friend@example.org'] });
    lockAll();
    await expect(prepareSecureSend(outgoing(), { mode: 'pgp', sign: true, encrypt: false }, deps)).rejects.toBeInstanceOf(SecureSendError);
    useCryptoKeysStore.setState({ keys: [] });
    await expect(prepareSecureSend(outgoing(), { mode: 'pgp', sign: true, encrypt: false }, deps)).rejects.toMatchObject({ code: 'no-own-key' });
  }, 60_000);
});

describe('an encrypted message with Bcc recipients', () => {
  const uploads = () => {
    const blobs = new Map<string, Uint8Array>();
    return {
      blobs,
      deps: {
        fetchBlob: async () => new Uint8Array([1, 2, 3]),
        upload: async (bytes: Uint8Array) => {
          blobs.set(`b${blobs.size}`, bytes);
          return `b${blobs.size - 1}`;
        },
      },
    };
  };
  const text = (bytes: Uint8Array) => bytesToBinary(bytes);

  it('splits off the Bcc recipients, each once, and takes the first when there is no To or Cc', () => {
    const list = (...emails: string[]) => emails.map((email) => ({ email }));
    expect(splitEncryptedRecipients({ to: list('a@x.org'), cc: list('b@x.org', 'A@x.org'), bcc: list('c@x.org', 'B@x.org', 'C@x.org', 'd@x.org') }))
      .toEqual({ shared: ['a@x.org', 'b@x.org'], own: ['c@x.org', 'd@x.org'] });
    expect(splitEncryptedRecipients({ to: [], bcc: list('c@x.org', 'd@x.org') })).toEqual({ shared: ['c@x.org'], own: ['d@x.org'] });
  });

  it('PGP: no one finds the key of a Bcc recipient in their message, and Sent keeps the Bcc list', async () => {
    const hidden = [await makePgpKey('hidden@example.org'), await makePgpKey('other@example.org')];
    await importPgpKey(me.privateKey, me.passphrase);
    for (const k of [friend, ...hidden]) await importPgpKey(k.publicKey);
    const { blobs, deps } = uploads();
    const send = await prepareSecureSend(
      { ...outgoing(['hidden@example.org', 'other@example.org']), messageId: 'lead@example.org' },
      { mode: 'pgp', sign: true, encrypt: true }, { ...deps, removesBcc: true },
    );
    expect(send.bccCopies?.map((c) => c.recipient)).toEqual(['hidden@example.org', 'other@example.org']);

    const keyIds = async (blobId: string) => {
      const found = detectPgp(blobs.get(blobId)!);
      return found.kind === 'pgp-mime-encrypted' ? (await encryptionKeyIds(found.ciphertext)).length : -1;
    };
    const opens = async (blobId: string, key: typeof me) => {
      const res = await openSecureMessage(blobs.get(blobId)!, 'me@example.org', {
        pgpDecryptionKeys: () => [key.unlocked],
        pgpOwnKeys: () => [{ id: 'k', publicKeyArmored: key.publicKey, unlocked: true }],
        pgpPublicKeys: () => [me.publicKey],
        smimeKeys: () => [],
      });
      return res?.status.noKey ? 'no key' : [res?.status.signature, res?.body?.text?.trim(), res?.attachments.length];
    };
    const opened = ['valid', 'see attached', 1];
    // To and the sender; then one Bcc recipient and the sender each.
    for (const id of [send.rawBlobId, ...send.bccCopies!.map((c) => c.blobId)]) expect(await keyIds(id)).toBe(2);
    expect(await opens(send.rawBlobId, friend)).toEqual(opened);
    expect(await opens(send.rawBlobId, hidden[0])).toBe('no key');
    expect(await opens(send.bccCopies![0].blobId, hidden[0])).toEqual(opened);
    expect(await opens(send.bccCopies![0].blobId, hidden[1])).toBe('no key');
    expect(await opens(send.bccCopies![1].blobId, me)).toEqual(opened);

    expect(text(blobs.get(send.rawBlobId)!)).toMatch(/^Bcc: hidden@example\.org, other@example\.org\r$/m);
    for (const c of send.bccCopies!) expect(text(blobs.get(c.blobId)!)).not.toMatch(/^Bcc:|hidden@|other@/m);

    // Gmail keeps one message per Message-ID: none may pass for another.
    const ids = [send.rawBlobId, ...send.bccCopies!.map((c) => c.blobId)].map((id) => /^Message-ID: (.*)\r$/im.exec(text(blobs.get(id)!))?.[1]);
    expect(ids[0]).toBe('<lead@example.org>');
    expect(new Set(ids).size).toBe(3);
    for (const c of send.bccCopies!) expect(text(blobs.get(c.blobId)!)).toMatch(/^References: <lead@example\.org>\r$/m);
  }, 60_000);

  it('leaves the Bcc list out where the server is not known to remove it, also with Bcc recipients only', async () => {
    const hidden = [await makePgpKey('hidden@example.org'), await makePgpKey('other@example.org')];
    await importPgpKey(me.privateKey, me.passphrase);
    for (const k of [friend, ...hidden]) await importPgpKey(k.publicKey);
    for (const to of [outgoing().to, []]) {
      const { blobs, deps } = uploads();
      await prepareSecureSend({ ...outgoing(['hidden@example.org', 'other@example.org']), to }, { mode: 'pgp', sign: false, encrypt: true }, deps);
      expect(blobs.size).toBe(to.length ? 3 : 2);
      for (const raw of blobs.values()) expect(text(raw)).not.toMatch(/^Bcc:|hidden@|other@/im);
    }
  }, 60_000);

  it('PGP: makes the copies again from the message in Sent, still signed', async () => {
    const hidden = await makePgpKey('hidden@example.org');
    await importPgpKey(me.privateKey, me.passphrase);
    for (const k of [friend, hidden]) await importPgpKey(k.publicKey);
    const { blobs, deps } = uploads();
    const send = await prepareSecureSend(
      { ...outgoing(['hidden@example.org']), messageId: 'lead@example.org', references: ['before@example.org'] },
      { mode: 'pgp', sign: true, encrypt: true }, { ...deps, removesBcc: true },
    );
    const [copy] = await rebuildBccCopies(blobs.get(send.rawBlobId)!, 'me@example.org', ['hidden@example.org'], deps);
    const raw = blobs.get(copy.blobId)!;
    expect(text(raw)).not.toMatch(/^Bcc:/m);
    expect(text(raw)).toMatch(/^Subject: Encrypted with attachment\r$/m);
    expect(text(raw)).toMatch(/^References: <before@example\.org> <lead@example\.org>\r$/m);
    expect(text(raw).match(/^Message-ID: .*$/gim)).toHaveLength(1);
    expect(text(raw)).not.toMatch(/^Message-ID: <lead@/im);
    const res = await openSecureMessage(raw, 'me@example.org', {
      pgpDecryptionKeys: () => [hidden.unlocked],
      pgpOwnKeys: () => [{ id: 'k', publicKeyArmored: hidden.publicKey, unlocked: true }],
      pgpPublicKeys: () => [me.publicKey],
      smimeKeys: () => [],
    });
    expect(res?.status).toMatchObject({ decrypted: true, signature: 'valid' });
    expect(res?.attachments).toHaveLength(1);

    lockAll();
    await expect(rebuildBccCopies(blobs.get(send.rawBlobId)!, 'me@example.org', ['hidden@example.org'], deps)).rejects.toMatchObject({ code: 'locked' });
  }, 60_000);

  it('S/MIME: each message names only its own recipients and the sender, also when made again', async () => {
    const [mine, to, bcc] = await Promise.all(['me@example.org', 'friend@example.org', 'hidden@example.org'].map((e) => makeSmimeCert(e)));
    await importPkcs12File(await makePkcs12([mine], [mine], 'pw'), 'pw');
    await importCertificate(to.certificate);
    await importCertificate(bcc.certificate);
    const { blobs, deps } = uploads();
    const send = await prepareSecureSend(outgoing(['hidden@example.org']), { mode: 'smime', sign: true, encrypt: true }, { ...deps, removesBcc: true });
    const [again] = await rebuildBccCopies(blobs.get(send.rawBlobId)!, 'me@example.org', ['hidden@example.org'], deps);

    const all: Array<TestCert & { id: string }> = [{ ...mine, id: 'me' }, { ...to, id: 'to' }, { ...bcc, id: 'bcc' }];
    const cmsOf = (blobId: string) => base64Decode(text(blobs.get(blobId)!).split('\r\n\r\n')[1]);
    expect(matchingKeyIds(cmsOf(send.rawBlobId), all).sort()).toEqual(['me', 'to']);
    expect(matchingKeyIds(cmsOf(send.bccCopies![0].blobId), all).sort()).toEqual(['bcc', 'me']);
    expect(matchingKeyIds(cmsOf(again.blobId), all).sort()).toEqual(['bcc', 'me']);

    const open = (blobId: string, cert: TestCert) => openSecureMessage(blobs.get(blobId)!, 'me@example.org', {
      pgpDecryptionKeys: () => [], pgpOwnKeys: () => [], pgpPublicKeys: () => [],
      smimeKeys: () => [{ id: 'k', certificate: cert.certificate, pkcs8: cert.pkcs8 }],
    });
    // The list is in the header of the message in Sent, not in what To decrypts.
    expect(text(blobs.get(send.rawBlobId)!)).toMatch(/^Bcc: hidden@example\.org\r$/m);
    const { smimeDecrypt } = await import('../smime/cms');
    const { mimeBytes } = await smimeDecrypt(cmsOf(send.rawBlobId), [{ id: 'to', certificate: to.certificate, pkcs8: to.pkcs8 }]);
    expect(text(mimeBytes)).not.toMatch(/hidden@/);
    for (const id of [send.bccCopies![0].blobId, again.blobId]) {
      expect((await open(id, bcc))?.status).toMatchObject({ decrypted: true, signature: 'valid' });
      expect(text(blobs.get(id)!)).not.toMatch(/^Bcc:/m);
    }
  }, 60_000);

  it('uploads nothing when a Bcc recipient has no key, and leaves a signed message as one', async () => {
    await importPgpKey(me.privateKey, me.passphrase);
    await importPgpKey(friend.publicKey);
    const { blobs, deps } = uploads();
    await expect(prepareSecureSend(outgoing(['hidden@example.org']), { mode: 'pgp', sign: false, encrypt: true }, deps))
      .rejects.toMatchObject({ code: 'missing-recipients', detail: ['hidden@example.org'] });
    expect(blobs.size).toBe(0);
    const signed = await prepareSecureSend(outgoing(['hidden@example.org']), { mode: 'pgp', sign: true, encrypt: false }, deps);
    expect(signed).toEqual({ rawBlobId: 'b0' });
    expect(text(blobs.get('b0')!)).not.toMatch(/hidden@/);
  }, 60_000);
});
