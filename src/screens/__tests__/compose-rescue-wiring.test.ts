import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// An expired session (or no connection) used to leave the composer's draft
// only in memory: Save Draft failed, and the text was lost with the app. The
// composer now keeps it on the device (lib/compose-rescue). No React Native
// renderer in the test env, so this checks the wiring.

const src = fs.readFileSync(path.resolve(__dirname, '..', 'ComposeScreen.tsx'), 'utf8');

describe('composer draft kept on the device', () => {
  it('keeps edits between saves, including pending editor input on backgrounding', () => {
    const recovery = src.slice(src.indexOf('const checkpoint ='), src.indexOf('// Debounced autosave'));
    expect(recovery).toContain('rescueDraft(owner,');
    expect(recovery).not.toContain('previousDraftId');
    expect(recovery).toContain('sendingRef.current');
    expect(recovery).toContain('copyingDraftParts');
    expect(recovery).toContain('setTimeout(');
    expect(recovery).toContain("AppState.addEventListener('change'");
    expect(recovery).toMatch(/getHtml\(\)[\s\S]*checkpointRef\.current\(html\)/);
    expect(src).toContain("draftStatus === 'saved' && !needsSave");
    expect(src).toContain('snapshot === latestRef.current.currentSnapshot');
  });

  it('keeps a draft the server could not take because of the session or the connection', () => {
    expect(src).toMatch(/\(isAuthError\(err\) \|\| isTransientNetworkError\(err\)\)\) \{\s+keptOnDeviceRef\.current = true;\s+try \{\s+await rescueDraft\(ownerLoginRef\.current, \{/);
    expect(src).toMatch(/throw new DraftKeptOnDeviceError\(err\);/);
  });

  it('reports the failed save when the device did not keep the draft either, and still saves it once the session is back', () => {
    expect(src).toMatch(/\} catch \(keepErr\) \{(?:(?!keptOnDeviceRef)[^}])*throw err;\s+\}\s+throw new DraftKeptOnDeviceError\(err\);/);
  });

  it('closes on Save Draft once the draft is kept, and says where it goes', () => {
    expect(src).toMatch(/if \(err instanceof DraftKeptOnDeviceError\) \{\s+\/\/[^\n]*\n\s+closedWithKeptDraftRef\.current = true;\s+allowLeaveRef\.current = true;/);
    expect(src).toMatch(/t\('email_composer\.draft_kept_title'/);
  });

  it('drops the kept copy once the server has the draft, or the message is sent or discarded', () => {
    expect(src).toMatch(/keptOnDeviceRef\.current = false;\s+void forgetRescuedDraft\(ownerLoginRef\.current, composeIdRef\.current\);/);
    expect(src).toMatch(/if \(allowLeaveRef\.current && !closedWithKeptDraftRef\.current\) void forgetRescuedDraft\(login, id\);/);
    // Syncs latestRef after reading live HTML from the editor so fast offline failures still rescue it.
    expect(src).toMatch(/if \(htmlChanged\) latestRef\.current = \{ \.\.\.latestRef\.current, bodyHtml: html, currentSnapshot: snapshot \};/);
    // Clears any typing checkpoint immediately upon queueing, sending, or discarding (not only on unmount).
    const queueBlock = src.slice(src.indexOf('const queueForLater ='), src.indexOf('setSending(true);'));
    expect(queueBlock).toContain('dropKeptDraft()');
    const discardBlock = src.slice(src.indexOf('const discardAndClose ='), src.indexOf('const showCloseDialog ='));
    expect(discardBlock).toContain('dropKeptDraft()');
    const sentBlock = src.slice(src.indexOf('const result = await sendEmail('), src.indexOf('void pruneEmailSubmissions();'));
    expect(sentBlock).toContain('dropKeptDraft()');
  });

  it('replaces no draft of a server that took the place of the one it was opened on', () => {
    expect(src).toMatch(/onServerChange\(\(accountId\) => \{\s+if \(accountId !== ownerLoginRef\.current\) return;[^}]*draftIdRef\.current = null;/);
    expect(src).toMatch(/assertSameServer\(\);\s+const saved = await saveDraftVersion\(/);
    expect(src).toMatch(/assertSameServer\(\);\s+\/\/[^\n]*\n\s+const holdFor = [^\n]*\n[^\n]*\n\s+const result = await sendEmail\(/);
    expect(src).toMatch(/assertSameServer\(\);[^;]*await discardDraft\(/);
  });

  it('saves a kept draft of an open composer once the session is back', () => {
    expect(src).toMatch(/if \(!sessionUp \|\| !online \|\| !keptOnDeviceRef\.current \|\| sendingRef\.current\) return;/);
  });
});
