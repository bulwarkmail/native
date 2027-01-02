import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Composer behaviour that lives in ComposeScreen itself, checked on its
// source (the suite has no React Native renderer).
const source = fs.readFileSync(path.resolve(__dirname, '../../screens/ComposeScreen.tsx'), 'utf8');

describe('ComposeScreen wiring', () => {
  it('lets a From picked by hand bring its own (possibly empty) signature', () => {
    expect(source).toMatch(/signatureIdentityFor\(primaryIdentity, identities, \{ pickedByUser: identityPickedByUser \}\)/);
    const sheet = source.slice(source.indexOf('<IdentitySheet'));
    expect(sheet.slice(0, 400)).toMatch(/onPick=\{\(identity\) => \{[^}]*setIdentityPickedByUser\(true\)/);
  });

  it('asks about a missing subject once per message', () => {
    const check = source.slice(source.indexOf('const passesSendWarnings'));
    expect(check).toMatch(/askSubject: emptySubjectWarningEnabled && !emptySubjectConfirmedRef\.current,/);
    expect(check).toMatch(/if \(answer\.subjectConfirmed\) emptySubjectConfirmedRef\.current = true;/);
  });

  it('closes without "unsaved changes" when the saved draft holds every change', () => {
    const guard = source.slice(source.indexOf('usePreventRemove('));
    const end = guard.indexOf('});\n') > -1 ? guard.indexOf('});\n') : guard.indexOf('});\r\n');
    const body = guard.slice(0, end);
    expect(body.indexOf('await savedAlready()')).toBeGreaterThan(-1);
    expect(body.indexOf('await savedAlready()')).toBeLessThan(body.indexOf('showCloseDialog('));
    const saved = source.slice(source.indexOf('const savedAlready'), source.indexOf('usePreventRemove('));
    // The editor's own content, compared with the last saved snapshot.
    expect(saved).toMatch(/editorRef\.current\?\.getHtml\(\)/);
    expect(saved).toMatch(/return snapshot === lastSavedRef\.current;/);
  });

  it('counts another From than the saved draft holds as unsaved', () => {
    expect(source).toMatch(/const needsSave = [^;]* \|\| fromChanged;/);
    const save = source.slice(source.indexOf('const saveDraftOnce'), source.indexOf('const saveDraft = ('));
    expect(save).toMatch(/if \(snapshot === lastSavedRef\.current && !fromUnsaved\(\) && !sealUnsaved\(\)\) return draftIdRef\.current;/);
    expect(save.indexOf('savedFromRef.current = fromKey;')).toBeGreaterThan(save.indexOf('await saveDraftVersion('));
    const autosave = source.slice(source.indexOf('// Debounced autosave'), source.indexOf('// ── Close guard'));
    expect(autosave).toMatch(/\}, \[currentSnapshot,[^\]]*\bfromKey, fromChanged\b/);
    const saved = source.slice(source.indexOf('const savedAlready'), source.indexOf('usePreventRemove('));
    expect(saved).toMatch(/if \(fromUnsaved\(\) \|\| sealUnsaved\(\)\) return false;/);
  });

  it('counts a file that is uploading or failed as missing from the saved draft', () => {
    const saved = source.slice(source.indexOf('const savedAlready'), source.indexOf('usePreventRemove('));
    expect(saved).toMatch(/if \(latestRef\.current\.attachments\.some\(\(a\) => a\.uploading \|\| !!a\.error\)\) return false;/);
    const close = source.slice(source.indexOf('const saveAndClose'), source.indexOf('const announceKeptDraft'));
    expect(close.indexOf('await uploadsSettled()')).toBeGreaterThan(-1);
    expect(close.indexOf('await uploadsSettled()')).toBeLessThan(close.indexOf('await savesWithoutFailedFiles()'));
    expect(close.indexOf('await savesWithoutFailedFiles()')).toBeLessThan(close.indexOf('await saveDraftRef.current('));
  });

  it('saves again once a picture in the text has uploaded', () => {
    const save = source.slice(source.indexOf('const saveDraftOnce'), source.indexOf('const saveDraft = ('));
    expect(save).toMatch(/lastSavedRef\.current = lacksPicture \? `\$\{snapshot\}\\0incomplete` : snapshot;/);
    const autosave = source.slice(source.indexOf('// Debounced autosave'), source.indexOf('// ── Close guard'));
    expect(autosave).toMatch(/\}, \[currentSnapshot, draftsMailbox\?\.id, primaryIdentity\?\.id, hasUploadInFlight/);
  });

  it("knows the parts behind a draft's pictures before their bytes have loaded", () => {
    const hydrate = source.slice(source.indexOf("// Hydrate the quoted original's inline images"), source.indexOf('const composeFromAccountEmail'));
    const registered = hydrate.indexOf('inlineRegistryRef.current.set(picture.cid!, picture)');
    expect(registered).toBeGreaterThan(-1);
    expect(registered).toBeLessThan(hydrate.indexOf('fetchBlobArrayBuffer('));
    expect(hydrate).toMatch(/const live = liveBlobId\(draftPartBlobsRef\.current, blobId\);/);
  });

  it('never replaces a draft whose parts could not be copied from its account', () => {
    const save = source.slice(source.indexOf('const saveDraftOnce'), source.indexOf('const saveDraft = ('));
    const kept = save.search(/draftIdRef\.current === draft\.id && attachments\.some\(\(a\) => !a\.blobId && a\.localId\.startsWith\('seed-'\)\)\) \{\s+draftIdRef\.current = null;/);
    expect(kept).toBeGreaterThan(-1);
    expect(kept).toBeLessThan(save.indexOf('await saveDraftVersion('));
    expect(source).toMatch(/if \(!isDirty \|\| !needsSave \|\| copyingDraftParts \|\|/);
  });

  it('saves on close only once a send under way is over', () => {
    const close = source.slice(source.indexOf('const saveAndClose'), source.indexOf('const announceKeptDraft'));
    expect(close).toMatch(/await sendRunRef\.current;\s+if \(allowLeaveRef\.current\) return;/);
    expect(close.indexOf('await sendRunRef.current')).toBeLessThan(close.indexOf('await saveDraftRef.current('));
  });

  it('plans the autosave again after a send that was stopped or failed', () => {
    expect(source).toMatch(/if \(!allowLeaveRef\.current\) countUnsentRun\(\);/);
    const autosave = source.slice(source.indexOf('// Debounced autosave'), source.indexOf('// ── Close guard'));
    expect(autosave).toMatch(/\}, \[currentSnapshot,[^\]]*\bunsentRuns\b[^\]]*\]\);/);
  });

  it('previews an attachment from the draft version that holds it now', () => {
    const preview = source.slice(source.indexOf('const previewAttachment'), source.indexOf('const togglePlainTextMode'));
    expect(preview).toMatch(/const live = liveBlobId\(draftPartBlobsRef\.current, entry\.blobId\);/);
    expect(preview).toMatch(/from: 'blob', blobId: live, accountId,/);
  });

  it('forgets a failed save once the text is back to the saved one', () => {
    expect(source).toMatch(/if \(needsSave \|\| draftStatus !== 'failed'\) return;\s+setDraftStatus\(lastSavedRef\.current \? 'saved' : 'idle'\);\s+if \(keptOnDeviceRef\.current && ownerLoginRef\.current\) \{\s+keptOnDeviceRef\.current = false;/);
  });

  it('counts text typed before the signature goes in as unsaved', () => {
    const embed = source.slice(source.indexOf('const signatureEmbeddedRef'), source.indexOf('// Identity switch or fresh'));
    expect(embed).toMatch(/const untouched = !latestRef\.current\.isDirty;/);
    expect(embed.match(/baselineRef\.current = /g)).toHaveLength(2);
    expect(embed.match(/if \(untouched\) baselineRef\.current = withSnapshotBody\(/g)).toHaveLength(2);
  });

  it('forwards the pictures of a message as files in plain text', () => {
    expect(source).toMatch(/const \[picturesAsFiles\] = React\.useState\(\(\) => plainTextMode && isReplyLike && mode === 'forward'\);/);
    expect(source).toMatch(/!picturesAsFiles && !!a\.cid && seedCidSet\.has\(/);
  });

  it('waits for the first autosave id and blocks queued saves after discard', () => {
    const discard = source.slice(source.indexOf('const discardAndClose'), source.indexOf('const showCloseDialog'));
    expect(discard).toMatch(/await inflightSaveRef\.current;[\s\S]*const id = draftIdRef\.current;[\s\S]*await discardDraft\(id, draftAccountRef\.current/);
    const save = source.slice(source.indexOf('const saveDraftOnce'), source.indexOf('const saveDraftOnceRef'));
    expect(save).toContain('if (discardedRef.current || !identity');
    expect(save).toContain('if (!discardedRef.current && outgoing');
    const onDiscard = source.slice(source.indexOf('const onDiscard'));
    expect(onDiscard).toContain('!inflightSaveRef.current');
  });

  it('offers Discard, which deletes a re-opened draft too', () => {
    const discard = source.slice(source.indexOf('const discardAndClose'), source.indexOf('const showCloseDialog'));
    expect(discard).toMatch(/if \(id && !loginMoved\(\)\) \{/);
    expect(discard).not.toMatch(/!draft\b/);
    const onDiscard = source.slice(source.indexOf('const onDiscard'));
    expect(onDiscard).toMatch(/discard_draft_message/);
    expect(onDiscard).toMatch(/onPress: \(\) => discardAndClose\(/);
    expect(source).toMatch(/onPress=\{onDiscard\}/);
  });

  it('puts the caret in the body of a reply, also after the signature goes in', () => {
    const fn = source.slice(source.indexOf('const focusReplyBody'), source.indexOf('const signatureEmbeddedRef'));
    expect(fn).toMatch(/if \(!isReplyLike \|\| \(mode !== 'reply' && mode !== 'replyAll'\)\) return;/);
    expect(fn).toMatch(/editorRef\.current\?\.focusEnd\(\);/);
    expect(fn).toMatch(/plainBodyRef\.current\?\.setSelection\(0, 0\);/);
    expect(fn).toMatch(/React\.useEffect\(\(\) => \{\s+focusReplyBody\(\);/);
    const embed = source.slice(source.indexOf('const signatureEmbeddedRef'), source.indexOf('// Identity switch: swap the signature block'));
    expect(embed).toMatch(/bumpBaseline\(\);\s+focusReplyBody\(\);/);
    expect(embed).toMatch(/setTimeout\(focusReplyBody, 0\);/);
  });

  it('offers no system autofill in the address fields', () => {
    const field = source.slice(source.indexOf('const renderRecipientField'), source.indexOf('const composer = ('));
    expect(field).toMatch(/autoComplete="off"/);
    expect(field).toMatch(/importantForAutofill="no"/);
  });

  it('writes the text part of a rich message with mail markup', () => {
    const build = source.slice(source.indexOf('const buildOutgoing'), source.indexOf('// Save one draft version'));
    expect(build).toMatch(/textBody = htmlToPlainText\(safeHtml, \{\s+mailMarkup: true,/);
  });

  // Stalwart 1.x lists a group's identity (team@) ahead of the login's own;
  // the From list, its fallbacks and the signature fallback took the first.
  it("orders the sender identities the login's own first, fresh and from the offline copy", () => {
    const load = source.slice(source.indexOf('const result = await loadComposerIdentities') - 600, source.indexOf('setIdentitiesFresh(result.fresh)'));
    expect(load).toMatch(/const cached = sortIdentities\(await readCachedIdentities\(login\), username\);/);
    expect(load).toMatch(/setIdentities\(sortIdentities\(result\.identities, username\)\);/);
    expect(source).toMatch(/const defaultIdentity = defaultSenderIdentity\(identities, activeEmail, preferredId\)!;/);
  });
});
