import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('return to list after an action on the open message', () => {
  const viewer = read('screens/EmailThreadScreen.tsx');

  it('leaves the viewer through one path after delete, archive, move, spam and a phishing report', () => {
    expect(viewer).toMatch(/const performDelete = \([^)]*\) => \{[\s\S]*?leaveRemoved\(email\.id\);\s*\};/);
    expect(viewer).toMatch(/const onArchive = \([^)]*\) => \{[\s\S]*?leaveRemoved\(email\.id\);/);
    expect(viewer).toMatch(/const onToggleSpam = \([^)]*\) => \{[\s\S]*?leaveRemoved\(email\.id\);\s*\};/);
    expect(viewer).toMatch(/reportEmailAsPhishing\(target[\s\S]*?leaveRemoved\(target\.id\);/);
    expect(viewer).toMatch(/const onMoveToMailbox = \(toId: string[^)]*\) => \{[\s\S]*?leaveRemoved\(email\.id\);\s*\};/);
  });

  it('leaves the viewer the same way after spam, move or delete on a whole conversation', () => {
    expect(viewer).toMatch(/if \(hasConversation\) \{[\s\S]*?\.then\(refreshAfterConversationAction\)[\s\S]*?\)\);\s*leaveRemoved\(email\.id, ids\);\s*return;/);
    expect(viewer).toMatch(/if \(isConversation\) \{[\s\S]*?\.then\(refreshAfterConversationAction\)[\s\S]*?leaveRemoved\(email\.id, targets\.map\(\(m\) => m\.id\)\);\s*return;/);
    expect(viewer).toMatch(/const execute = \(\) => \{\s*run\(\)\.catch\([\s\S]*?\);\s*leaveRemoved\(email\.id, targets\.map\(\(m\) => m\.id\)\);\s*\};/);
    expect(viewer).toMatch(/if \(embedded\) \{\s*if \(onRemovedMessages\) onRemovedMessages\(\[removedId, \.\.\.alsoRemoved/);
    expect(read('components/MessagePane.tsx')).toMatch(/onRemovedMessages=\{handleRemovedMessages\}/);
    expect(read('screens/MailTab.tsx')).toMatch(/paneNextAfterRemoval\(emails, removedKeys\.current, current, gone, rowKeyOf/);
    expect(read('screens/UnifiedInboxScreen.tsx')).toMatch(/removeUnifiedPaneRow\(emailsRef\.current, current, active, rowKey, removedEmailId, activePageRef\.current, alsoRemoved\)/);
  });

  it('opens the next page on a phone unless the setting returns to the list', () => {
    expect(viewer).toMatch(/if \(returnToListAfterAction\(false\)\) \{\s*navigation\.goBack\(\);/);
    expect(viewer).toMatch(/const next = pageAfterRemoval\(emailsRef\.current, removedId, alsoRemoved\);/);
    expect(viewer).toMatch(/const \[emails, setEmails\] = React\.useState<Email\[\]>/);
  });

  it('leaves the pane without removing the row after marking unread', () => {
    expect(read('components/MessagePane.tsx')).toMatch(/onLeaveToList=\{onClose\}/);
    expect(read('components/MessagePane.tsx')).toMatch(/onMarkedUnread=\{onMarkedUnread\}/);
    expect(read('screens/MailTab.tsx')).toMatch(/onClose=\{close\}/);
  });

  it('empties the reading pane instead of opening the next message when the setting is on', () => {
    expect(read('screens/MailTab.tsx')).toMatch(/const showNextAfterRemoval = React\.useCallback\(\(emailId\?: string, alsoRemoved: string\[\] = \[\]\) => \{\s*const current = openRef\.current;\s*if \(!current\) return;[\s\S]*?if \(returnToListAfterAction\(true\)\) \{\s*close\(\);\s*return;\s*\}/);
    expect(read('screens/UnifiedInboxScreen.tsx')).toMatch(/setEmails\(rows\);\s*if \(next && !returnToListAfterAction\(true\)\) openRow\(next, rows\);\s*else closePane\(\);/);
  });

  it('opens the next message, or the one above, after mark unread unless it returns to the list', () => {
    expect(viewer).toMatch(/const undoUnread = onMarkedUnread\?\.\(email\.id\);\s*setKeyword\(email, '\$seen', false\)\.catch\(\(err\) => \{\s*undoUnread\?\.\(\);\s*failed\(err\);\s*\}\);\s*const nextPage = returnToListAfterAction\(embedded\) \? null : pageAfterRemoval\(emailsRef\.current, email\.id\);\s*if \(nextPage\) goToIndex\(emailsRef\.current\.indexOf\(nextPage\)\);\s*else if \(embedded\) onLeaveToList\?\.\(\);\s*else navigation\.goBack\(\);/);
  });

  it('pages the next message in the iPad pane over the list without the messages just removed', () => {
    const mail = read('screens/MailTab.tsx');
    expect(mail).toMatch(/const \{ pending, rows, next \} = paneNextAfterRemoval\(emails, removedKeys\.current, current, gone, rowKeyOf, useSettingsStore\.getState\(\)\.disableThreading\);\s*removedKeys\.current = pending;/);
    expect(mail).not.toMatch(/visibleRows\(\)/);
    expect(mail).toMatch(/if \(next\) openEmail\(next, rows\);/);
    expect(mail).toMatch(/emailIds: pages\.filter\(\(page\) => accountIdOfRow\(page\) === accountIdOfRow\(email\)\)\.map\(\(page\) => page\.id\)/);
    expect(mail).toMatch(/removedKeys\.current = pendingStillListed\(removedKeys\.current, state\.emails, rowKeyOf\);/);
  });

  it('shows a message marked unread in the unified pane as unread, and that same row read again if that failed', () => {
    const unified = read('screens/UnifiedInboxScreen.tsx');
    expect(unified).toMatch(/const markPaneRowUnread = React\.useCallback\(\(emailId: string\) => \{[\s\S]*?patchRows\(\[row\], \{ \$seen: null \}\);\s*return \(\) => patchRows\(\[row\], \{ \$seen: true \}\);/);
    expect(unified).toMatch(/onMarkedUnread=\{markPaneRowUnread\}/);
    expect(unified).toMatch(/onClose=\{closePane\}/);
  });

  it('is offered under Settings > Email Behavior', () => {
    const settings = read('components/settings/ReadingSettings.tsx');
    expect(settings).toMatch(/<Select\s+value=\{returnToList\.choice\}\s+onChange=\{\(v\) => chooseReturnToList\(v as ReturnToListChoice\)\}/);
    expect(settings).toMatch(/settings\.email_behavior\.after_action\.label/);
    expect(settings).not.toMatch(/ToggleSwitch checked=\{returnToList/);
  });

  it('explains Automatic only while it is picked, and cannot be changed while the organisation locks it', () => {
    const settings = read('components/settings/ReadingSettings.tsx');
    expect(settings).toMatch(/description=\{returnToList\.choice === 'automatic' \? t\('settings\.email_behavior\.after_action\.automatic_description'[^}]*\) : undefined\}\s*locked=\{returnToListLocked\}/);
    expect(settings).toMatch(/const returnToListLocked = useSettingLocked\('returnToListAfterAction'\);/);
  });
});
