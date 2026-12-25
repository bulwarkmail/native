// Reading and sending PGP and S/MIME mail (#58): what the app builds for a
// send is read back by the reader, signatures verify (and fail when the
// message is changed), locked and missing keys are reported.
import { beforeAll, describe, expect, it } from 'vitest';
import * as openpgp from 'openpgp';
import { buildSecureMessage } from '../secure-send';
import { openSecureMessage, secureKindHint, type SecureKeyAccess } from '../secure-message';
import type { BodyPart } from '../../../api/types';
import { parseEntity, wrapPgpEncrypted, type MimeMessageInput } from '../mime';
import { makePgpKey, makeSmimeCert, useNodeCrypto, type TestCert } from './helpers';

beforeAll(() => {
  useNodeCrypto();
});

const input = (from: string, to: string): MimeMessageInput => ({
  from: { name: 'Sender Name', email: from },
  to: [{ email: to }],
  subject: 'Grüße aus dem Test',
  textBody: 'Hallo Welt\nzweite Zeile mit Umlaut: äöü',
  htmlBody: '<p>Hallo <b>Welt</b></p>',
  attachments: [{ filename: 'notes.txt', contentType: 'text/plain', content: new TextEncoder().encode('attached bytes') }],
});

const decode = (b: Uint8Array) => new TextDecoder().decode(b);
const encode = (s: string) => new TextEncoder().encode(s);

/** `raw` as one part of a multipart/mixed, with a file beside it. */
function withFileBeside(raw: Uint8Array): Uint8Array {
  const text = decode(raw);
  const entity = text.slice(text.search(/^Content-Type:/m));
  return encode([
    'From: alice@example.org', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="outer"', '',
    '--outer', entity, '--outer', 'Content-Type: application/pdf; name="other.pdf"', 'Content-Disposition: attachment; filename="other.pdf"', '', 'x', '--outer--', '',
  ].join('\r\n'));
}

function pgpAccess(own: Array<{ id: string; publicKey: string; unlocked?: openpgp.PrivateKey }>, publics: string[]): SecureKeyAccess {
  return {
    pgpDecryptionKeys: () => own.flatMap((k) => (k.unlocked ? [k.unlocked] : [])),
    pgpOwnKeys: () => own.map((k) => ({ id: k.id, publicKeyArmored: k.publicKey, unlocked: !!k.unlocked })),
    pgpPublicKeys: () => publics,
    smimeKeys: () => [],
  };
}

it('stops splitting a multipart nested very deep', () => {
  const open = Array.from({ length: 200 }, (_, i) => `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n`).join('');
  let levels = 0;
  for (let node = parseEntity(open); node.children.length; node = node.children[0]) levels++;
  expect(levels).toBe(20);
});

describe('PGP/MIME', () => {
  let alice: Awaited<ReturnType<typeof makePgpKey>>;
  let bob: Awaited<ReturnType<typeof makePgpKey>>;

  beforeAll(async () => {
    alice = await makePgpKey('alice@example.org');
    bob = await makePgpKey('bob@example.org', 'bobs pass', 'rsa');
  }, 60_000);

  it('a signed and encrypted message decrypts for the recipient with a valid signature', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'pgp', sign: true, encrypt: true }, {
      pgp: { signingKey: alice.unlocked, encryptionKeys: [bob.publicKey, alice.publicKey] },
    });
    const text = decode(raw);
    expect(text).toMatch(/Content-Type: multipart\/encrypted; protocol="application\/pgp-encrypted";/);
    expect(text).not.toContain('Hallo Welt');
    expect(text).not.toMatch(/^Bcc:/m);

    const res = await openSecureMessage(raw, alice.email, pgpAccess([{ id: 'bob', publicKey: bob.publicKey, unlocked: bob.unlocked }], [alice.publicKey]));
    expect(res?.status).toMatchObject({ kind: 'pgp', encrypted: true, decrypted: true, signature: 'valid', signerEmail: alice.email });
    expect(res?.body?.html).toContain('<b>Welt</b>');
    expect(res?.body?.text).toContain('äöü');
    expect(res?.attachments.map((a) => [a.name, decode(a.bytes)])).toEqual([['notes.txt', 'attached bytes']]);
  }, 60_000);

  it('the sender can read their own Sent copy (encrypt-to-self)', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'pgp', sign: false, encrypt: true }, {
      pgp: { encryptionKeys: [bob.publicKey, alice.publicKey] },
    });
    const res = await openSecureMessage(raw, alice.email, pgpAccess([{ id: 'alice', publicKey: alice.publicKey, unlocked: alice.unlocked }], []));
    expect(res?.status).toMatchObject({ decrypted: true, signature: 'none' });
  }, 30_000);

  it('asks to unlock when the key it is encrypted to is locked, and says so when no key fits', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'pgp', sign: false, encrypt: true }, {
      pgp: { encryptionKeys: [bob.publicKey] },
    });
    const locked = await openSecureMessage(raw, alice.email, pgpAccess([{ id: 'bob', publicKey: bob.publicKey }], []));
    expect(locked?.status).toMatchObject({ encrypted: true, decrypted: false, lockedKeyIds: ['bob'] });
    expect(locked?.body).toBeNull();

    const none = await openSecureMessage(raw, alice.email, pgpAccess([{ id: 'alice', publicKey: alice.publicKey, unlocked: alice.unlocked }], []));
    expect(none?.status).toMatchObject({ encrypted: true, decrypted: false, noKey: true });
  }, 30_000);

  it('a signed message verifies, and fails once a byte of the signed part changes', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'pgp', sign: true, encrypt: false }, {
      pgp: { signingKey: alice.unlocked },
    });
    const text = decode(raw);
    expect(text).toMatch(/multipart\/signed; micalg="pgp-sha256"; protocol="application\/pgp-signature";/);
    const access = pgpAccess([], [alice.publicKey]);
    const ok = await openSecureMessage(raw, alice.email, access);
    expect(ok?.status).toMatchObject({ signature: 'valid', signerEmail: alice.email, encrypted: false });
    expect(ok?.body?.text).toContain('Hallo Welt');

    const tampered = encode(text.replace('Hallo Welt', 'Hallo Wels'));
    const bad = await openSecureMessage(tampered, alice.email, access);
    expect(bad?.status.signature).toBe('invalid');

    const unknown = await openSecureMessage(raw, alice.email, pgpAccess([], []));
    expect(unknown?.status.signature).toBe('unknown');
  }, 30_000);

  it('flags a signature by a key whose address is not the From address', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'pgp', sign: true, encrypt: false }, {
      pgp: { signingKey: alice.unlocked },
    });
    const res = await openSecureMessage(raw, 'mallory@example.org', pgpAccess([], [alice.publicKey]));
    expect(res?.status).toMatchObject({ signature: 'valid', signerMismatch: true });
    // Nor when From has a name and no address.
    expect((await openSecureMessage(raw, '', pgpAccess([], [alice.publicKey])))?.status.signerMismatch).toBe(true);
  }, 30_000);

  it('says when the message has more than its signature covers', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'pgp', sign: true, encrypt: false }, {
      pgp: { signingKey: alice.unlocked },
    });
    const access = pgpAccess([], [alice.publicKey]);
    expect((await openSecureMessage(raw, alice.email, access))?.status.partlySigned).toBeUndefined();
    const beside = await openSecureMessage(withFileBeside(raw), alice.email, access);
    expect(beside?.status).toMatchObject({ signature: 'valid', partlySigned: true });
    expect(beside?.body).toBeNull();
    // A third part inside the multipart/signed is not covered either.
    const boundary = /boundary="([^"]+)"/.exec(decode(raw))![1];
    const third = encode(decode(raw).replace(`--${boundary}--`, `--${boundary}\r\nContent-Type: application/pdf\r\n\r\nx\r\n--${boundary}--`));
    expect((await openSecureMessage(third, alice.email, access))?.status).toMatchObject({ signature: 'valid', partlySigned: true });
    // Nor when the closing delimiter is missing.
    const unclosed = encode(decode(third).replace(`--${boundary}--`, ''));
    expect((await openSecureMessage(unclosed, alice.email, access))?.status).toMatchObject({ signature: 'valid', partlySigned: true });
    // Nor when only the server reads the message as having one.
    const part = (type: string, ...subParts: unknown[]) => ({ type, ...(subParts.length ? { subParts } : {}) }) as unknown as BodyPart;
    const covered = [part('multipart/mixed', part('text/plain'), part('text/plain')), part('application/pgp-signature')];
    const seen = async (structure: BodyPart) => (await openSecureMessage(raw, alice.email, access, undefined, structure))?.status.partlySigned;
    expect(await seen(part('multipart/signed', ...covered))).toBeUndefined();
    expect(await seen(part('multipart/signed', ...covered, part('application/pdf')))).toBe(true);
    expect(await seen(part('multipart/mixed', part('text/plain'), part('application/pdf')))).toBe(true);

    const signed = await openpgp.sign({ message: await openpgp.createCleartextMessage({ text: 'signed in the clear' }), signingKeys: alice.unlocked }) as string;
    const inline = (after: string) => encode(`From: ${alice.email}\r\nContent-Type: text/plain\r\n\r\n${signed.replace(/\r?\n/g, '\r\n')}${after}`);
    expect((await openSecureMessage(inline(''), alice.email, access))?.status.partlySigned).toBeUndefined();
    expect((await openSecureMessage(inline('\r\nmore text\r\n'), alice.email, access))?.status).toMatchObject({ signature: 'valid', partlySigned: true });
  }, 30_000);

  it('says when the key that signed names no address', async () => {
    const { privateKey, publicKey } = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ name: 'Alice' }], format: 'armored' });
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'pgp', sign: true, encrypt: false }, {
      pgp: { signingKey: await openpgp.readPrivateKey({ armoredKey: privateKey }) },
    });
    const res = await openSecureMessage(raw, alice.email, pgpAccess([], [publicKey]));
    expect(res?.status).toMatchObject({ signature: 'valid', signerUnnamed: true });
  }, 30_000);

  it('reads inline PGP: an encrypted body and a cleartext-signed one, even quoted-printable', async () => {
    const armored = await openpgp.encrypt({ message: await openpgp.createMessage({ text: 'inline secret' }), encryptionKeys: await openpgp.readKey({ armoredKey: bob.publicKey }) });
    const inlineEnc = encode(`From: ${alice.email}\r\nSubject: x\r\nContent-Type: text/plain\r\n\r\n${armored}`);
    const enc = await openSecureMessage(inlineEnc, alice.email, pgpAccess([{ id: 'bob', publicKey: bob.publicKey, unlocked: bob.unlocked }], []));
    expect(enc?.status).toMatchObject({ decrypted: true });
    expect(enc?.body?.text).toBe('inline secret');

    const signed = await openpgp.sign({ message: await openpgp.createCleartextMessage({ text: 'signed in the clear' }), signingKeys: alice.unlocked });
    const qp = (signed as string).replace(/=/g, '=3D').replace(/\r?\n/g, '\r\n');
    const inlineSigned = encode(`From: ${alice.email}\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${qp}`);
    const sig = await openSecureMessage(inlineSigned, alice.email, pgpAccess([], [alice.publicKey]));
    expect(sig?.status).toMatchObject({ signature: 'valid', signerEmail: alice.email });
    expect(sig?.body?.text).toBe('signed in the clear');
  }, 30_000);

  it('shows a decrypted text whose first line looks like a header field in full', async () => {
    const text = 'Achtung: Treffen verschoben\r\n\r\nZweiter Absatz';
    const armored = await openpgp.encrypt({ message: await openpgp.createMessage({ binary: encode(text) }), encryptionKeys: await openpgp.readKey({ armoredKey: bob.publicKey }) });
    const raw = encode(`From: ${alice.email}\r\nContent-Type: text/plain\r\n\r\n${armored}`);
    const res = await openSecureMessage(raw, alice.email, pgpAccess([{ id: 'bob', publicKey: bob.publicKey, unlocked: bob.unlocked }], []));
    expect(res?.body?.text).toBe(text);
  }, 30_000);

  it('renders a header-protected inner part (RFC 9788) instead of showing its source (#98)', async () => {
    // What Stalwart's encryption at rest encrypts: the protected headers,
    // an HP-Outer copy of each, then the original body. The header block
    // runs past 512 bytes.
    const inner = [
      'Date: Sun, 08 Nov 2026 16:25:42 +0000',
      'Message-ID: <01M6XZN6XZDWHWN0RX5Y09DDYZ@mail.example.com>',
      'Reply-To: <support@example.com>',
      'Subject:',
      ' =?UTF-8?q?Watch_the_game_last_night=3F!=3F_=E2=98=98=EF=B8=8F?=',
      'From: "Brian | Example" <news@example.com>',
      'To: <reader@example.org>',
      'HP-Outer: Date: Sun, 08 Nov 2026 16:25:42 +0000',
      'HP-Outer: Message-ID: <01M6XZN6XZDWHWN0RX5Y09DDYZ@mail.example.com>',
      'HP-Outer: Reply-To: <support@example.com>',
      'HP-Outer: Subject: =?UTF-8?q?Watch_the_game_last_night=3F!=3F_=E2=98=98=EF=B8=8F?=',
      'HP-Outer: From: "Brian | Example" <news@example.com>',
      'HP-Outer: To: <reader@example.org>',
      'Content-Type: multipart/alternative;',
      ' boundary=43dede65d20e6e8c33119261b87f8921a208b425c9e42a64c6d85e4f4061; hp="cipher"',
      '',
      '--43dede65d20e6e8c33119261b87f8921a208b425c9e42a64c6d85e4f4061',
      'Content-Transfer-Encoding: quoted-printable',
      'Content-Type: text/plain; charset="iso-8859-1"',
      '',
      'Caf=E9 talk: I=92m typing this at 7:08am, after staying up late to watch=',
      ' the game.',
      '--43dede65d20e6e8c33119261b87f8921a208b425c9e42a64c6d85e4f4061',
      'Content-Transfer-Encoding: quoted-printable',
      'Content-Type: text/html; charset=UTF-8',
      '',
      '<html><body><p class=3D"note">Caf=C3=A9 talk: I=E2=80=99m typing this at 7:0=',
      '8am.</p></body></html>',
      '--43dede65d20e6e8c33119261b87f8921a208b425c9e42a64c6d85e4f4061--',
      '',
    ].join('\r\n');
    expect(inner.indexOf('\r\n\r\n')).toBeGreaterThan(512);

    const armored = await openpgp.encrypt({
      message: await openpgp.createMessage({ binary: encode(inner) }),
      encryptionKeys: await openpgp.readKey({ armoredKey: bob.publicKey }),
    });
    const raw = wrapPgpEncrypted(armored as string, { from: { email: 'news@example.com' }, to: [{ email: 'reader@example.org' }], subject: '...' });
    const res = await openSecureMessage(raw, 'news@example.com', pgpAccess([{ id: 'bob', publicKey: bob.publicKey, unlocked: bob.unlocked }], []));

    expect(res?.status).toMatchObject({ kind: 'pgp', encrypted: true, decrypted: true });
    expect(res?.body?.html).toContain('<p class="note">Café talk: I’m typing this at 7:08am.</p>');
    expect(res?.body?.text).toBe('Café talk: I’m typing this at 7:08am, after staying up late to watch the game.');
    for (const shown of [res?.body?.html, res?.body?.text]) {
      expect(shown).not.toContain('HP-Outer');
      expect(shown).not.toContain('Content-Type');
      expect(shown).not.toContain('--43dede65');
    }
  }, 30_000);

  it('takes the subject from the encrypted part when a gateway obscured it, and hides the legacy display (RFC 9788)', async () => {
    // Stalwart's encryption gateway with header protection: the outer
    // Subject reads [...], the encrypted part carries the real one, hp="cipher"
    // on its Content-Type, and each text part starts with a legacy display
    // element for clients without header protection.
    const inner = [
      'Subject: =?UTF-8?q?Quartalszahlen_f=C3=BCr_Q3?=',
      'From: <cfo@example.com>',
      'To: <reader@example.org>',
      'HP-Outer: Subject: [...]',
      'Content-Type: multipart/alternative; boundary="b1"; hp="cipher"',
      '',
      '--b1',
      'Content-Type: text/plain; charset=utf-8; hp-legacy-display=1',
      '',
      'Subject: Quartalszahlen für Q3',
      '',
      'Die Zahlen liegen bei.',
      '--b1',
      'Content-Type: text/html; charset=utf-8; hp-legacy-display=1',
      '',
      '<html><body>',
      '<div class="header-protection-legacy-display">',
      '<pre>Subject: Quartalszahlen für Q3</pre></div>',
      '<p>Die Zahlen liegen bei.</p></body></html>',
      '--b1--',
      '',
    ].join('\r\n');
    const armored = await openpgp.encrypt({
      message: await openpgp.createMessage({ binary: encode(inner) }),
      encryptionKeys: await openpgp.readKey({ armoredKey: bob.publicKey }),
    });
    const raw = wrapPgpEncrypted(armored as string, { from: { email: 'cfo@example.com' }, to: [{ email: 'reader@example.org' }], subject: '[...]' });
    const res = await openSecureMessage(raw, 'cfo@example.com', pgpAccess([{ id: 'bob', publicKey: bob.publicKey, unlocked: bob.unlocked }], []));

    expect(res?.status).toMatchObject({ encrypted: true, decrypted: true });
    expect(res?.protectedHeaders).toMatchObject({ subject: 'Quartalszahlen für Q3', from: '<cfo@example.com>' });
    expect(res?.body?.text?.trim()).toBe('Die Zahlen liegen bei.');
    expect(res?.body?.html).toContain('<p>Die Zahlen liegen bei.</p>');
    expect(res?.body?.html).not.toContain('header-protection-legacy-display');
    expect(res?.body?.html).not.toContain('Subject:');
  }, 30_000);

  it('leaves the subject and a body starting with header-like lines alone without header protection', async () => {
    const inner = [
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Subject: not a legacy display',
      '',
      'Body.',
      '',
    ].join('\r\n');
    const armored = await openpgp.encrypt({
      message: await openpgp.createMessage({ binary: encode(inner) }),
      encryptionKeys: await openpgp.readKey({ armoredKey: bob.publicKey }),
    });
    const raw = wrapPgpEncrypted(armored as string, { from: { email: 'a@example.com' }, to: [{ email: 'reader@example.org' }], subject: 'Plain subject' });
    const res = await openSecureMessage(raw, 'a@example.com', pgpAccess([{ id: 'bob', publicKey: bob.publicKey, unlocked: bob.unlocked }], []));

    expect(res?.protectedHeaders).toBeUndefined();
    expect(res?.body?.text).toContain('Subject: not a legacy display');
  }, 30_000);

  it('reads a long text of start lines without an end in one pass', async () => {
    const lines = '-----BEGIN PGP MESSAGE-----\r\n-----BEGIN PGP SIGNED MESSAGE-----\r\n'.repeat(60_000);
    expect(await openSecureMessage(encode(`From: a@example.org\r\nContent-Type: text/plain\r\n\r\n${lines}`), 'a@example.org', pgpAccess([], []))).toBeNull();
  }, 10_000);

  it('leaves ordinary mail alone', async () => {
    const plain = encode('From: a@example.org\r\nContent-Type: text/plain\r\n\r\nnothing to see');
    expect(await openSecureMessage(plain, 'a@example.org', pgpAccess([], []))).toBeNull();
  });
});

describe('S/MIME', () => {
  let alice: TestCert;
  let bob: TestCert;

  function smimeAccess(keys: Array<{ cert: TestCert; unlocked: boolean }>): SecureKeyAccess {
    return {
      pgpDecryptionKeys: () => [],
      pgpOwnKeys: () => [],
      pgpPublicKeys: () => [],
      smimeKeys: () => keys.map((k) => ({ id: k.cert.email, certificate: k.cert.certificate, ...(k.unlocked ? { pkcs8: k.cert.pkcs8 } : {}) })),
    };
  }

  beforeAll(async () => {
    alice = await makeSmimeCert('alice@example.org');
    bob = await makeSmimeCert('bob@example.org');
  }, 60_000);

  const signer = (c: TestCert) => ({ pkcs8: c.pkcs8, certificate: c.certificate, chain: [], algorithm: 'RSA-2048' });

  it('a detached-signed message verifies and names the signer; a changed byte fails it', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'smime', sign: true, encrypt: false }, { smime: { signer: signer(alice) } });
    const text = decode(raw);
    expect(text).toMatch(/multipart\/signed; protocol="application\/pkcs7-signature";/);
    const ok = await openSecureMessage(raw, alice.email, smimeAccess([]));
    expect(ok?.status).toMatchObject({ kind: 'smime', signature: 'valid', signerEmail: alice.email, selfSigned: true, encrypted: false });
    expect(ok?.body?.html).toContain('<b>Welt</b>');

    const bad = await openSecureMessage(encode(text.replace('Hallo Welt', 'Hallo Wels')), alice.email, smimeAccess([]));
    expect(bad?.status.signature).toBe('invalid');
    expect(bad?.status.error).toMatch(/digest|does not match/i);
  }, 30_000);

  it('says when the message has more than its signature covers', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'smime', sign: true, encrypt: false }, { smime: { signer: signer(alice) } });
    expect((await openSecureMessage(raw, alice.email, smimeAccess([])))?.status.partlySigned).toBeUndefined();
    const res = await openSecureMessage(withFileBeside(raw), alice.email, smimeAccess([]));
    expect(res?.status).toMatchObject({ signature: 'valid', partlySigned: true });
    expect(res?.body).toBeNull();
  }, 30_000);

  it('hands out the attachments of a message wrapped in its signature', async () => {
    const { smimeSignOpaque } = await import('../smime/cms');
    const { buildMimeMessage } = await import('../mime');
    const { smimeMessage } = await import('./helpers');
    const cms = await smimeSignOpaque(buildMimeMessage(input(alice.email, bob.email)), signer(alice));
    const res = await openSecureMessage(smimeMessage(cms, 'signed-data', alice.email), alice.email, smimeAccess([]));
    expect(res?.status).toMatchObject({ signature: 'valid', encrypted: false, wrapped: true });
    expect(res?.attachments.map((a) => a.name)).toEqual(['notes.txt']);
  }, 30_000);

  it('takes every address of the certificate as the signer\'s', async () => {
    const both = await makeSmimeCert('a.mueller@example.org', { extraEmails: ['info@example.org'] });
    const raw = await buildSecureMessage(input('info@example.org', bob.email), { mode: 'smime', sign: true, encrypt: false }, { smime: { signer: signer(both) } });
    const res = await openSecureMessage(raw, 'Info@example.org', smimeAccess([]));
    expect(res?.status).toMatchObject({ signature: 'valid', signerEmail: 'info@example.org' });
    expect(res?.status.signerMismatch).toBeUndefined();
  }, 30_000);

  it('checks the certificate dates against the day the message arrived', async () => {
    const hoursAgo = (n: number) => new Date(Date.now() - n * 3600_000);
    const old = await makeSmimeCert('old@example.org', { notAfter: hoursAgo(2) });
    const raw = await buildSecureMessage(input(old.email, bob.email), { mode: 'smime', sign: true, encrypt: false }, { smime: { signer: signer(old) } });
    const open = async (receivedAt?: string) => (await openSecureMessage(raw, old.email, smimeAccess([]), receivedAt))?.status;
    expect(await open(hoursAgo(3).toISOString())).toMatchObject({ signature: 'valid', certExpired: true });
    expect(await open(hoursAgo(1).toISOString())).toMatchObject({ signature: 'invalid', error: expect.stringMatching(/expired/) });
    expect(await open()).toMatchObject({ signature: 'invalid' });
  }, 30_000);

  it('checks the signature against the certificate the signer info names, whichever comes first', async () => {
    const asn1js = await import('asn1js');
    const pkijs = await import('pkijs');
    const { smimeSignOpaque, smimeVerifyOpaque } = await import('../smime/cms');
    // The same issuer and serial number, but for the case of the name.
    const named = await makeSmimeCert('carol@example.org', { serial: 7 });
    const other = await makeSmimeCert('dave@example.org', { serial: 7, issuer: 'CAROL@example.org' });
    const der = await smimeSignOpaque(encode('Content-Type: text/plain\r\n\r\nhello'), { ...signer(named), pkcs8: other.pkcs8, chain: [other.certificate] });
    const sd = new pkijs.SignedData({ schema: new pkijs.ContentInfo({ schema: asn1js.fromBER(der.slice().buffer).result }).content });
    sd.certificates!.reverse();
    const cms = new Uint8Array(new pkijs.ContentInfo({ contentType: '1.2.840.113549.1.7.2', content: sd.toSchema(true) }).toSchema().toBER(false));
    expect((await smimeVerifyOpaque(cms, named.email)).status).toMatchObject({ signatureValid: false, signerEmail: named.email });
  }, 60_000);

  it('finds the signer by key id among the certificates of the chain', async () => {
    const asn1js = await import('asn1js');
    const pkijs = await import('pkijs');
    const { smimeSignOpaque, smimeVerifyOpaque } = await import('../smime/cms');
    const der = await smimeSignOpaque(encode('Content-Type: text/plain\r\n\r\nhello'), { ...signer(alice), chain: [bob.certificate] });
    const sd = new pkijs.SignedData({ schema: new pkijs.ContentInfo({ schema: asn1js.fromBER(der.slice().buffer).result }).content });
    const cert = new pkijs.Certificate({ schema: asn1js.fromBER(alice.certificate.slice().buffer).result });
    const keyId = await crypto.subtle.digest('SHA-1', cert.subjectPublicKeyInfo.subjectPublicKey.valueBlock.valueHexView.slice());
    sd.signerInfos[0].sid = new asn1js.Primitive({ idBlock: { tagClass: 3, tagNumber: 0 }, valueHex: keyId });
    const cms = new Uint8Array(new pkijs.ContentInfo({ contentType: '1.2.840.113549.1.7.2', content: sd.toSchema(true) }).toSchema().toBER(false));
    expect((await smimeVerifyOpaque(cms, alice.email)).status).toMatchObject({ signatureValid: true, signerEmail: alice.email });

    // A key id the certificate says itself, made another way.
    const own = await makeSmimeCert('erin@example.org', { keyId: new Uint8Array([1, 2, 3, 4]) });
    const signed = await smimeSignOpaque(encode('Content-Type: text/plain\r\n\r\nhello'), { ...signer(own), chain: [bob.certificate] });
    const other = new pkijs.SignedData({ schema: new pkijs.ContentInfo({ schema: asn1js.fromBER(signed.slice().buffer).result }).content });
    other.signerInfos[0].sid = new asn1js.Primitive({ idBlock: { tagClass: 3, tagNumber: 0 }, valueHex: new Uint8Array([1, 2, 3, 4]).buffer });
    const named = new Uint8Array(new pkijs.ContentInfo({ contentType: '1.2.840.113549.1.7.2', content: other.toSchema(true) }).toSchema().toBER(false));
    expect((await smimeVerifyOpaque(named, own.email)).status).toMatchObject({ signatureValid: true, signerEmail: own.email });
  }, 30_000);

  it('shows all of the signed content, also when it reads as ASN.1', async () => {
    const { smimeSignOpaque, smimeVerifyOpaque } = await import('../smime/cms');
    const content = new Uint8Array([0x04, 0x03, 0x61, 0x62, 0x63]);
    const opened = await smimeVerifyOpaque(await smimeSignOpaque(content, signer(alice)), alice.email);
    expect(opened.status.signatureValid).toBe(true);
    expect(Array.from(opened.mimeBytes)).toEqual(Array.from(content));
  }, 30_000);

  it('a signed and encrypted message decrypts for the recipient and verifies the inner signature', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'smime', sign: true, encrypt: true }, {
      smime: { signer: signer(alice), recipientCerts: [bob.certificate], senderCert: alice.certificate },
    });
    const text = decode(raw);
    expect(text).toMatch(/application\/pkcs7-mime; smime-type=enveloped-data/);
    expect(text).not.toContain('Hallo');

    const res = await openSecureMessage(raw, alice.email, smimeAccess([{ cert: bob, unlocked: true }]));
    expect(res?.status).toMatchObject({ encrypted: true, decrypted: true, signature: 'valid', signerEmail: alice.email });
    expect(res?.body?.text).toContain('äöü');
    expect(res?.attachments.map((a) => a.name)).toEqual(['notes.txt']);

    // The sender's own copy.
    const own = await openSecureMessage(raw, alice.email, smimeAccess([{ cert: alice, unlocked: true }]));
    expect(own?.status.decrypted).toBe(true);
  }, 30_000);

  it('opens a message encrypted to an elliptic-curve certificate, the sender\'s copy included', async () => {
    const carol = await makeSmimeCert('carol@example.org', { curve: 'P-256' });
    const dave = await makeSmimeCert('dave@example.org', { curve: 'P-384' });
    const raw = await buildSecureMessage(input(carol.email, dave.email), { mode: 'smime', sign: false, encrypt: true }, {
      smime: { recipientCerts: [dave.certificate], senderCert: carol.certificate },
    });
    for (const cert of [carol, dave]) {
      const res = await openSecureMessage(raw, carol.email, smimeAccess([{ cert, unlocked: true }]));
      expect(res?.status).toMatchObject({ encrypted: true, decrypted: true });
      expect(res?.body?.text).toContain('Hallo Welt');
    }
    const locked = await openSecureMessage(raw, carol.email, smimeAccess([{ cert: dave, unlocked: false }]));
    expect(locked?.status.lockedKeyIds).toEqual([dave.email]);
  }, 30_000);

  it('reports a locked key and a message no key of ours can open', async () => {
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'smime', sign: false, encrypt: true }, {
      smime: { recipientCerts: [bob.certificate], senderCert: bob.certificate },
    });
    const locked = await openSecureMessage(raw, alice.email, smimeAccess([{ cert: bob, unlocked: false }]));
    expect(locked?.status).toMatchObject({ encrypted: true, decrypted: false, lockedKeyIds: [bob.email] });
    const none = await openSecureMessage(raw, alice.email, smimeAccess([{ cert: alice, unlocked: true }]));
    expect(none?.status).toMatchObject({ noKey: true, decrypted: false });
  }, 30_000);

  it('writes AES-256-CBC EnvelopedData, which other clients read', async () => {
    const { parseEntity, bytesToBinary, decodeBody } = await import('../mime');
    const pkijs = await import('pkijs');
    const asn1js = await import('asn1js');
    const raw = await buildSecureMessage(input(alice.email, bob.email), { mode: 'smime', sign: false, encrypt: true }, {
      smime: { recipientCerts: [bob.certificate], senderCert: alice.certificate },
    });
    const der = decodeBody(parseEntity(bytesToBinary(raw)));
    const ci = new pkijs.ContentInfo({ schema: asn1js.fromBER(der.slice().buffer).result });
    const env = new pkijs.EnvelopedData({ schema: ci.content });
    expect(env.encryptedContentInfo.contentEncryptionAlgorithm.algorithmId).toBe('2.16.840.1.101.3.4.1.42');
    expect(env.recipientInfos).toHaveLength(2);
  }, 30_000);
});

describe('secureKindHint', () => {
  it('spots PGP and S/MIME from the structure or the text, without a download', () => {
    expect(secureKindHint({ bodyStructure: { type: 'multipart/encrypted', subParts: [{ type: 'application/pgp-encrypted' }] } as never })).toBe('pgp');
    expect(secureKindHint({ bodyStructure: { type: 'multipart/signed', subParts: [{ type: 'text/plain' }, { type: 'application/pkcs7-signature' }] } as never })).toBe('smime');
    expect(secureKindHint({ bodyStructure: { type: 'application/pkcs7-mime' } as never })).toBe('smime');
    expect(secureKindHint({ preview: '-----BEGIN PGP MESSAGE----- hQEM' } as never)).toBe('pgp');
    expect(secureKindHint({ bodyStructure: { type: 'text/plain' } as never, preview: 'hello' } as never)).toBeNull();
  });
});
