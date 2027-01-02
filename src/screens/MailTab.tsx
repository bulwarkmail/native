import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import EmailListScreen from './EmailListScreen';
import UnifiedInboxScreen from './UnifiedInboxScreen';
import MessagePane from '../components/MessagePane';
import SidebarDrawer from '../components/SidebarDrawer';
import type { RootStackParamList } from '../navigation/types';
import { showMailFolders, useUnifiedView } from '../navigation/unified-view';
import type { Email } from '../api/types';
import { accountIdOfRow, useEmailStore, viewerParamsForRow } from '../stores/email-store';
import { setMailDrawerAvailable } from '../stores/drawer-store';
import { useSettingsStore } from '../stores/settings-store';
import { prefetchMessage } from '../lib/email-detail-cache';
import { rowKeyOf } from '../lib/thread-utils';
import { useMailLayout } from '../lib/use-mail-layout';
import { leavesShownList, paneNextAfterRemoval, paneRows, pendingStillListed, useMessagePane, type ThreadParams } from '../lib/use-message-pane';
import { returnToListAfterAction } from '../lib/return-to-list';
import { linkedPaneParams, linkedRowIndex, paneRowAfterRefresh, useLinkedMessage } from '../lib/use-linked-message';
import { folderLinkSettled, usePendingMailFolder } from '../navigation/pending-mail-folder';
import type { LinkedMessage } from '../navigation/pending-mail-message';
import { useColors } from '../theme/colors';
import type { ThemePalette } from '../theme/tokens';

type RootNav = NativeStackNavigationProp<RootStackParamList, 'MainTabs'>;

function threadParamsFor(email: Email): ThreadParams {
  // Name the account of the folder the row is from (the open one, or one a
  // filter picked), so the viewer never has to guess it.
  return {
    emailId: email.id,
    threadId: email.threadId,
    subject: email.subject,
    jmapAccountId: accountIdOfRow(email),
    // A row of an "All folders" list or a tag view names its own account
    // instead, and pages over that account's rows.
    ...viewerParamsForRow(email),
  };
}

function visibleRows(removed: ReadonlySet<string> = new Set()): Email[] {
  return paneRows(useEmailStore.getState().emails, removed, rowKeyOf, useSettingsStore.getState().disableThreading);
}

function threaded(): boolean {
  return !useSettingsStore.getState().disableThreading;
}

/**
 * The Mail tab. On a phone it is the list, and a message opens on the stack.
 * Where the tab has room (`useMailLayout`) the message opens in a pane next
 * to the list, and with more room the folder list is a permanent sidebar; the
 * same viewer screen runs in the pane with a navigation that keeps it there.
 * A unified view (All inboxes, All mail, ...) takes the place of the list and
 * its pane, between the folder list and the tab bar like any folder (#119).
 */
export default function MailTab({ navigation }: { navigation: RootNav }) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const readingPane = useSettingsStore((s) => s.readingPane);
  // Sized from the tab's own room, right of the tab rail (whose width follows
  // its labels), and one pane when the reader would get less than its
  // minimum (#104).
  const layout = useMailLayout(true);
  const focused = useIsFocused();
  const hasDrawer = layout.ready && !layout.hasSidebar;
  React.useEffect(() => {
    setMailDrawerAvailable(hasDrawer);
    return () => setMailDrawerAvailable(false);
  }, [hasDrawer]);
  const pane = useMessagePane(navigation, layout.isSplit, readingPane === 'off', focused);
  const { show, close, openRef, pageRef, setActiveKey, place, follow, settleAction } = pane;

  const removedKeys = React.useRef<ReadonlySet<string>>(new Set());
  const openEmail = React.useCallback((email: Email, pages?: readonly Email[]) => {
    const params = pages
      ? { ...threadParamsFor(email), emailIds: pages.filter((page) => accountIdOfRow(page) === accountIdOfRow(email)).map((page) => page.id) }
      : threadParamsFor(email);
    // Start on the body now: mounting the viewer takes a while.
    prefetchMessage(email, params.jmapAccountId);
    if (!layout.isSplit) {
      navigation.navigate('EmailThread', params);
      return;
    }
    const key = rowKeyOf(email);
    const index = Math.max(0, visibleRows(removedKeys.current).findIndex((e) => rowKeyOf(e) === key));
    show({ params, rowKey: key, index });
  }, [layout.isSplit, navigation, show]);

  // Another folder: its list has nothing to do with the message on show.
  const currentMailboxId = useEmailStore((s) => s.currentMailboxId);
  const unified = useUnifiedView((s) => s.target);
  const mailAccountId = useEmailStore((s) => s.activeAccountId);
  const shownList = React.useRef({ mailboxId: currentMailboxId, unified, accountId: mailAccountId });
  React.useEffect(() => {
    const prev = shownList.current;
    shownList.current = { mailboxId: currentMailboxId, unified, accountId: mailAccountId };
    if (leavesShownList(prev, shownList.current)) {
      removedKeys.current = new Set();
      close();
    }
  }, [currentMailboxId, unified, mailAccountId, close]);

  const folderSettled = usePendingMailFolder((s) => folderLinkSettled(s, currentMailboxId));
  const openLinked = React.useCallback((message: LinkedMessage) => {
    if (!layout.isSplit) {
      navigation.navigate('EmailThread', message);
      return;
    }
    const rows = visibleRows(removedKeys.current);
    const index = linkedRowIndex(rows, message, accountIdOfRow, threaded());
    if (index < 0) {
      show({ params: message, rowKey: '', index: -1 });
      return;
    }
    const row = rows[index];
    const params = linkedPaneParams(message, threadParamsFor(row));
    prefetchMessage(row.id === message.emailId ? row : { id: message.emailId, threadId: message.threadId }, params.jmapAccountId);
    show({ params, rowKey: rowKeyOf(row), index });
  }, [layout.isSplit, navigation, show]);
  useLinkedMessage(focused && layout.ready && !unified && folderSettled, openLinked);

  React.useEffect(() => useEmailStore.subscribe((state, prev) => {
    if (state.emails === prev.emails) return;
    removedKeys.current = pendingStillListed(removedKeys.current, state.emails, rowKeyOf);
    const current = openRef.current;
    if (!current) return;
    const found = paneRowAfterRefresh(visibleRows(removedKeys.current), current, pageRef.current, accountIdOfRow, rowKeyOf, threaded());
    if (found) place(found.index, found.rowKey);
  }), [openRef, pageRef, place]);

  // Signed out, the next sign-in starts on its folders.
  React.useEffect(() => showMailFolders, []);

  // A message that moved out of the list (deleted, archived, moved, marked
  // spam) leaves the pane to the row that took its place, as Apple Mail does.
  const showNextAfterRemoval = React.useCallback((emailId?: string, alsoRemoved: string[] = []) => {
    const current = openRef.current;
    if (!current) return;
    const { emails } = useEmailStore.getState();
    const openRow = emails.find((e) => rowKeyOf(e) === current.rowKey);
    const ids = new Set(emailId ? [emailId, ...alsoRemoved] : []);
    const gone = emailId
      ? emails.filter((e) => ids.has(e.id) && (!openRow || accountIdOfRow(e) === accountIdOfRow(openRow))).map(rowKeyOf)
      : [current.rowKey];
    const { pending, rows, next } = paneNextAfterRemoval(emails, removedKeys.current, current, gone, rowKeyOf, useSettingsStore.getState().disableThreading);
    removedKeys.current = pending;
    if (returnToListAfterAction(true)) {
      close();
      return;
    }
    if (current.index < 0) {
      close();
      return;
    }
    if (next) openEmail(next, rows);
    else close();
  }, [openRef, openEmail, close]);

  const onActiveChange = React.useCallback((id: string, threadId?: string) => {
    const current = openRef.current;
    const found = current
      ? paneRowAfterRefresh(visibleRows(removedKeys.current), current, { emailId: id, threadId }, accountIdOfRow, rowKeyOf, threaded())
      : null;
    if (found) place(found.index, found.rowKey);
    else setActiveKey(null);
  }, [openRef, place, setActiveKey]);

  // From a folder or a unified view, a new message from the active account.
  const compose = React.useCallback(() => navigation.navigate('Compose'), [navigation]);

  const list = (
    <EmailListScreen
      onComposePress={compose}
      onEmailPress={openEmail}
      activeRowKey={layout.isSplit ? pane.activeKey : null}
      split={layout.isSplit}
      sidebarDocked={layout.hasSidebar}
      covered={!!unified}
    />
  );
  // The room right of a docked folder list, for a unified view's list and pane.
  const roomWidth = layout.listWidth + layout.detailWidth;

  // On a wide window the stored reading pane setting picks the layout: wait
  // for it, so the list mounts once and the split never flashes up (#93).
  if (!layout.ready) return <View style={styles.row} onLayout={layout.onLayout} />;

  // One tree for both layouts, so the list keeps its place (scroll, search)
  // when the split comes or goes (a rotation, a fold); the row measures the
  // room it has. Under a unified view the folder list stays mounted too, as
  // it did under the screen the view used to be.
  return (
    <View style={styles.row} onLayout={layout.onLayout}>
      {layout.hasSidebar && <SidebarDrawer docked onClose={noop} />}
      {unified && (
        <View style={styles.fill}>
          <UnifiedInboxScreen
            // Each view starts as a list of its own: no search or selection carried over.
            key={`${unified.view ?? ''}/${unified.role ?? 'inbox'}`}
            navigation={navigation}
            role={unified.role}
            view={unified.view}
            width={roomWidth}
            sidebarDocked={layout.hasSidebar}
            onComposePress={compose}
          />
        </View>
      )}
      <View style={[layout.isSplit ? [styles.listPane, { width: layout.listWidth }] : styles.fill, unified && styles.hidden]}>{list}</View>
      {layout.isSplit && !unified && (
        <View style={styles.fill}>
          <MessagePane
            message={pane.open}
            navigation={navigation}
            onRemoved={showNextAfterRemoval}
            onReplace={pane.replace}
            onActiveChange={onActiveChange}
            onFollow={follow}
            onCompose={settleAction}
            onClose={close}
          />
        </View>
      )}
    </View>
  );
}

function noop() {}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    row: { flex: 1, flexDirection: 'row', backgroundColor: c.background },
    listPane: { borderRightWidth: 1, borderRightColor: c.border },
    fill: { flex: 1 },
    hidden: { display: 'none' },
  });
}
