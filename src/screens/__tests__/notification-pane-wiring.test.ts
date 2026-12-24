import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..', '..', '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const between = (code: string, start: string, end: string) => code.slice(code.indexOf(start), code.indexOf(end, code.indexOf(start)));

describe('a tapped notification on a wide window', () => {
  const app = read('App.tsx');

  it('goes through openMessage instead of pushing the full-screen viewer', () => {
    const tap = between(app, 'async function navigateToNotificationTap', '\n}\n');
    expect(tap).toContain('openMessage(navigationRef, {');
    expect(tap).not.toContain("navigate('EmailThread'");
  });

  it('opens message links and widgets the same way', () => {
    const link = between(app, 'async function openDeepLink', '\n}\n');
    expect(link).toContain('openMessage: (params) => openMessage(navigationRef, params)');
  });

  it('releases the folder link wait when mailbox loading finishes empty', () => {
    const list = read('src/screens/EmailListScreen.tsx');
    expect(list).toContain('ensureMailboxes().catch(() => undefined).finally(');
    expect(list).toContain('if (selects) pending.select(id);');
  });
});

describe('the viewer on a wide window', () => {
  const viewer = read('src/screens/EmailThreadScreen.tsx');

  it('drops Prev and Next when there is nothing to page to', () => {
    expect(viewer).toContain("{paged && (\n                <BottomBarButton\n                  icon={<ChevronLeft");
    expect(viewer).toContain("{paged && (\n                <BottomBarButton\n                  icon={<ChevronRight");
  });

  it('keeps one star, the toolbar\'s', () => {
    expect(viewer).toContain('subjectStar={!wideWindow}');
    expect(viewer).toContain(') : subjectStar && (');
  });
});

describe('resizing a window with a message open', () => {
  it('marks the viewer that took the message out of the pane', () => {
    const pane = read('src/lib/use-message-pane.ts');
    expect(pane).toContain("navigation.navigate('EmailThread', { ...params, fromPane: true })");
  });

  it('hands the shown message back to the pane when the window grows', () => {
    const viewer = read('src/screens/EmailThreadScreen.tsx');
    expect(viewer).toContain('returnsToPane({');
    expect(viewer).toContain('setPendingMailMessage(');
  });
});

describe('the pager while the window is resized', () => {
  it('ignores where the system left the pager for a moment after its width changed', () => {
    const viewer = read('src/screens/EmailThreadScreen.tsx');
    expect(viewer).toContain('settleUntil.current = Date.now() + PAGER_SETTLE_MS;');
    expect(viewer).toContain('pageAfterScroll({ settling,');
  });

  it('follows the reader as soon as the user drags it', () => {
    const viewer = read('src/screens/EmailThreadScreen.tsx');
    expect(viewer).toMatch(/onDragBegin = React\.useCallback\(\(\) => \{\n\s+settleUntil\.current = 0;/);
  });

  it('turns one page per swipe when Android reports the end of the swipe twice', () => {
    const viewer = read('src/screens/EmailThreadScreen.tsx');
    expect(viewer).toMatch(/settleUntil\.current = Date\.now\(\) \+ PAGER_SETTLE_MS;\n\s+setActiveEmailId\(target\.id\);/);
  });
});

describe('the quick reply while the message moves between the pane and the full-screen reader', () => {
  it('shares the unsent text and the send under way with whichever reader shows the message', () => {
    const box = read('src/components/email/QuickReplyBox.tsx');
    expect(box).toContain('const draftKey = quickReplyKey(ownerLoginRef.current, jmapAccountId, email.id);');
    expect(box).toContain('const { text, setText, busy, run, markSending, transfer } = useQuickReplyDraft(draftKey);');
    expect(box).toContain('const send = () => run(sendInner);');
    expect(box).toContain('onChangeText={setText}');
    expect(box).not.toMatch(/React\.useState\((''|false)\)/);
  });

  it('keeps the text and the full composer out of reach while a send is being checked or sent', () => {
    const box = read('src/components/email/QuickReplyBox.tsx');
    expect(box).toContain('onPress={() => transfer(onMoreOptions)}');
    expect(box).toContain('disabled={busy !== null}');
    expect(box).toContain('editable={busy === null}');
  });
});

describe('the list row that follows the reader', () => {
  it('goes by the loaded message\'s conversation when the opener did not know it', () => {
    const viewer = read('src/screens/EmailThreadScreen.tsx');
    expect(viewer).toContain('const activeThreadId = email?.threadId ?? emails[currentIndex]?.threadId;');
    expect(viewer.indexOf('const activeThreadId')).toBeGreaterThan(viewer.indexOf('const email = React.useMemo('));
  });
});

describe('a message waiting to open when more than one Mail tab is alive', () => {
  it('is only picked up by the Mail tab on show', () => {
    const mailTab = read('src/screens/MailTab.tsx');
    expect(mailTab).toContain('const focused = useIsFocused();');
    expect(mailTab).toContain('useLinkedMessage(focused && layout.ready && !unified && folderSettled, openLinked);');
    const unified = read('src/screens/UnifiedInboxScreen.tsx');
    expect(unified).toContain('const focused = useIsFocused();');
    expect(unified).toContain('useLinkedMessage(focused, openLinked);');
  });
});

describe('the folder pane after the message paged to leaves the list', () => {
  it('keeps the pane at the row of the message on show, so the next one is the one after it', () => {
    const mailTab = read('src/screens/MailTab.tsx');
    expect(mailTab).toMatch(/paneRowAfterRefresh\(visibleRows\(removedKeys\.current\), current, \{ emailId: id, threadId \}, accountIdOfRow, rowKeyOf, threaded\(\)\)/);
    expect(mailTab).toContain('if (found) place(found.index, found.rowKey);');
  });

  it('moves the pane row with the message paged to when new mail arrives above it', () => {
    const mailTab = read('src/screens/MailTab.tsx');
    expect(mailTab).toMatch(/paneRowAfterRefresh\(visibleRows\(removedKeys\.current\), current, pageRef\.current, accountIdOfRow, rowKeyOf, threaded\(\)\);\s*if \(found\) place\(found\.index, found\.rowKey\);\s*\}\), \[openRef, pageRef, place\]\);/);
  });
});

describe('a Reply action that waits for the saved replies', () => {
  it('runs through useReplyAction with the reader\'s focus and only for the message it was asked for', () => {
    const viewer = read('src/screens/EmailThreadScreen.tsx');
    expect(viewer).toContain("wanted: route.params.action === 'reply',");
    expect(viewer).toContain('message: email && email.id === route.params.emailId ? email : null,');
    expect(viewer).toMatch(/message: email && email\.id === route\.params\.emailId \? email : null,\s*focused,/);
    expect(viewer).toContain("open: () => navigateCompose('reply', source),");
  });

  it('settles the Reply when the reader replies to that message by hand', () => {
    const viewer = read('src/screens/EmailThreadScreen.tsx');
    expect(viewer).toMatch(/if \(mode !== 'forward' && source\.id === route\.params\.emailId\) reply\.settle\(\);/);
  });

  it('hands a Reply still waiting back to the pane when the window widens, and opens nothing itself', () => {
    const viewer = read('src/screens/EmailThreadScreen.tsx');
    expect(viewer).toContain('action: replyActionToHandBack({ action: route.params.action, opened: reply.opened.current, samePage: activeEmailId === route.params.emailId }),');
    expect(viewer).toMatch(/reply\.handBack\(\);\s*navigation\.goBack\(\);/);
  });
});
