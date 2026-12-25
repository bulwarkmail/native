import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Sign / encrypt in the composer (#58) as wired in ComposeScreen, checked on
// its source (the suite has no RN renderer): the options sheet gets the
// availability, a secure send goes out as the uploaded raw message, and it
// never lands in the Outbox, which would send it as plain mail later.
const source = fs.readFileSync(path.resolve(__dirname, '../../screens/ComposeScreen.tsx'), 'utf8');
const reader = fs.readFileSync(path.resolve(__dirname, '../../components/email/MessageContent.tsx'), 'utf8');

describe('ComposeScreen sign / encrypt wiring', () => {
  it('passes the keys the From address has to the options sheet', () => {
    expect(source).toMatch(/<ComposerOptionsSheet[\s\S]{0,800}secureAvailable=\{secureAvailable\}/);
  });

  it('sends the signed / encrypted blob through sendEmail', () => {
    expect(source).toMatch(/const prepared = await prepareSecureBlob\(secureChoice, outgoing, target\.accountId\);/);
    expect(source).toMatch(/requireTls: requireTls && supportsSubmissionExtension\('REQUIRETLS', target\.accountId\),\s*\.\.\.secureSend,/);
  });

  it('keeps a secure send out of the Outbox', () => {
    const block = source.slice(source.indexOf('if (secureChoice) {'), source.indexOf('const target = await sendTargetFor(primaryIdentity'));
    expect(block).toMatch(/if \(!useNetworkStore\.getState\(\)\.online\) \{[\s\S]*?return;/);
    expect(block).toMatch(/\} else \{\s*queuedOutgoing = outgoing;/);
  });
});

describe('drafts of a message marked for encryption', () => {
  const save = source.slice(source.indexOf('const saveDraftOnce'), source.indexOf('const saveDraft = ('));

  it('saves the encrypted version, never the readable one, and nothing without a key', () => {
    expect(save.indexOf('if (noSealKey) {')).toBeLessThan(save.indexOf('saveDraftVersion('));
    expect(save).toMatch(/if \(seal && sealKey\) \{[\s\S]*?version = sealed;/);
    expect(save).toMatch(/await saveDraftVersion\(\s*version,/);
    expect(save).toMatch(/\.\.\.\(latestSealRef\.current \? \{ encrypt: latestSealRef\.current \} : \{\}\),/);
  });

  it('saves again when Encrypt is switched on or off', () => {
    expect(source).toMatch(/const sealUnsaved = \(\) => !!draftIdRef\.current && savedSealRef\.current !== seal;/);
    expect(source).toMatch(/const fromChanged = fromUnsaved\(\) \|\| sealUnsaved\(\);/);
    expect(source).toMatch(/\bunsentRuns, seal, noSealKey\]\);/);
  });

  it('decrypts an encrypted draft before the composer opens', () => {
    const app = fs.readFileSync(path.resolve(__dirname, '../../../App.tsx'), 'utf8');
    const route = fs.readFileSync(path.resolve(__dirname, '../../screens/ComposeRoute.tsx'), 'utf8');
    expect(app).toMatch(/screens\/ComposeRoute'\)\.default/);
    expect(route).toMatch(/if \(!draft\?\.encrypted \|\| opened\) return <ComposeScreen /);
  });
});

describe('reader wiring', () => {
  it('shows the decrypted body and the banner', () => {
    expect(reader).toMatch(/const secure = useSecureMessage\(email, jmapAccountId\);/);
    expect(reader).toMatch(/bodyOverride=\{bodyOverride\}/);
    expect(reader).toMatch(/<SecureMessageBanner status=/);
    // A signed message's attachments are already listed by the server.
    expect(reader).toMatch(/\(secure\.result\?\.status\.encrypted \|\| secure\.result\?\.status\.wrapped\) && secure\.result\.attachments\.length/);
  });
});
