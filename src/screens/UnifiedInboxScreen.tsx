import React from 'react';
import {
  View, Text, StyleSheet, FlatList, ActivityIndicator, Pressable, Alert, AppState,
} from 'react-native';
import { SafeAreaView, useHeaderBesideWindowControls } from '../lib/window-controls';
import { useDensity, useTypography } from '../theme/dynamic';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import {
  Star, Paperclip, AlertTriangle, X, Square, SquareCheck, Check,
  Mail as MailIcon, MailOpen, Archive, Trash2, ShieldAlert, ShieldCheck, Folder,
  TrashX,
} from '../components/icons';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/types';
import SenderAvatar from '../components/SenderAvatar';
import MessagePane from '../components/MessagePane';
import { openMailDrawer } from '../stores/drawer-store';
import { MailListSubheader, MailPhoneHeader, MailSearchPill } from '../components/MailListHeader';
import { HeaderMenuButton, screenHeaderRow } from '../components/ScreenHeader';
import { ComposeFab, LIST_BOTTOM_CLEARANCE } from '../components/ComposeFab';
import { SwipeableRow } from '../components/SwipeableRow';
import { useDragSelection } from '../components/useDragSelection';
import { isDraftEmail } from '../lib/draft-context';
import { useMessagePrefetch } from '../lib/use-message-prefetch';
import { SwipeLockedFlatList } from '../components/SwipeLockedFlatList';
import { usePullRefresh } from '../lib/pull-refresh';
import { refreshWithSession } from '../lib/session-recovery';
import { ROW_PRESS_DELAY_MS } from '../components/swipe-gesture';
import { RowHoverActions, useRowHoverList } from '../components/RowHoverActions';
import { rowHoverActions, type RowHoverAction } from '../lib/row-hover-actions';
import {
  fetchUnifiedInbox, patchUnifiedKeywords, moveUnifiedEmails, deleteUnifiedEmails, unifiedPermanentDeleteCount, emptyUnifiedRole,
  unifiedCanArchive, unifiedPerAccountLimit, UnifiedActionError,
  unifiedSnippetStamp, shiftPositions, positionsAfterPage, keepUnreachableAccounts, putBackRows, type UnifiedEmail, type UnifiedRole, type CrossView, type UnifiedInboxResult,
} from '../api/unified-inbox';
import { withSearchSnippets } from '../lib/search-snippet';
import { returnToListAfterAction } from '../lib/return-to-list';
import { toast } from '../stores/toast-store';
import { SearchSnippetText } from '../components/email/SearchSnippetText';
import { useAccountStore } from '../stores/account-store';
import { useAuthStore } from '../stores/auth-store';
import { useSettingsStore, type SwipeAction } from '../stores/settings-store';
import { usePolicyFeature } from '../stores/policy-store';
import { swipeActionShown } from '../lib/swipe-actions';
import { useLocaleStore } from '../stores/locale-store';
import { formatListDate } from '../lib/date-format';
import { singleLine, subjectLine } from '../lib/single-line';
import { listAddressLabel } from '../lib/list-sender';
import { useOwnDomainAddress } from '../lib/use-own-domain-address';
import { cleanPreview } from '../lib/preview-text';
import { prefetchMessage, rememberRows } from '../lib/email-detail-cache';
import { confirmPermanentDelete } from '../lib/delete-confirm';
import { confirmMailRemoval } from '../lib/mail-removal-confirm';
import { onStateChangeType } from '../lib/state-change-bus';
import { describeSenderVerification, senderWarningOf } from '../lib/email-headers';
import { brandIndicatorDomain } from '../lib/avatar-bimi';
import { useInternalMailDomains } from '../lib/avatar-internal-domains';
import { createUnifiedReloadTracker } from '../lib/unified-reload';
import { mailLayoutFor, useLayout } from '../lib/use-layout';
import { listBackStep } from '../lib/list-back';
import { useBackWhileFocused } from '../lib/use-back-while-focused';
import { showMailFolders } from '../navigation/unified-view';
import { useMessagePane } from '../lib/use-message-pane';
import { linkedRowIndex, removeUnifiedPaneRow, unifiedRowAccount, useLinkedMessage } from '../lib/use-linked-message';
import type { LinkedMessage } from '../navigation/pending-mail-message';
import { spacing, typography, componentSizes, radius, type ThemePalette } from '../theme/tokens';
import { useColors } from '../theme/colors';

interface Props {
  navigation: NativeStackNavigationProp<RootStackParamList, 'MainTabs'>;
  /** Per-role unified view ("All Sent", ...); the inbox when no `view` is set. */
  role?: UnifiedRole;
  /** Cross-folder view: every included folder, unread only, starred only. */
  view?: CrossView;
  /** Room for the list and the reading pane: the Mail tab less a docked folder list. */
  width: number;
  /** The folder list is docked next to this one, so there is no drawer to open. */
  sidebarDocked: boolean;
  /** The Mail tab's compose button, as on a folder (#194): writes from the active account. */
  onComposePress: () => void;
}

const PAGE_SIZE = 25;

// A bare address on one of the user's own IDN domains reads as written (#1100).
function senderName(
  email: UnifiedEmail,
  showRecipient: boolean,
  unknown: string,
  formatAddress: (address: string) => string,
): string {
  if (showRecipient) {
    const to = email.to?.[0];
    if (to) return listAddressLabel(to, formatAddress, unknown);
  }
  return listAddressLabel(email.from?.[0], formatAddress, unknown);
}

function rowKey(e: UnifiedEmail): string {
  return `${e.sourceAccountId}:${e.jmapAccountId}:${e.id}`;
}

/**
 * A unified view, shown by the Mail tab in place of the folder list (#119):
 * the tab bar stays, and the menu button opens the same folder drawer.
 */
export default function UnifiedInboxScreen({ navigation, role = 'inbox', view, width, sidebarDocked, onComposePress }: Props) {
  const besideControls = useHeaderBesideWindowControls();
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const dyn = useTypography();
  const density = useDensity();
  const showPreview = useSettingsStore((s) => s.showPreview);
  const accounts = useAccountStore((s) => s.accounts);
  const activeAccountId = useAuthStore((s) => s.activeAccountId);
  const switchAccount = useAuthStore((s) => s.switchAccount);
  const dateFormat = useSettingsStore((s) => s.dateFormat);
  const dateLocale = useSettingsStore((s) => s.dateLocale);
  const timeFormat = useSettingsStore((s) => s.timeFormat);
  const includeGroup = useSettingsStore((s) => s.includeGroupInUnified);
  const crossAccount = useSettingsStore((s) => s.unifiedCrossAccount);
  const deleteAction = useSettingsStore((s) => s.deleteAction);
  const permanentlyDeleteJunk = useSettingsStore((s) => s.permanentlyDeleteJunk);
  // The organisation's Archive gate: a stored Archive swipe does nothing while it is off.
  const archiveEnabled = usePolicyFeature('archiveActionEnabled');
  const swipeLeftAction = swipeActionShown(useSettingsStore((s) => s.swipeLeftAction), archiveEnabled);
  const swipeRightAction = swipeActionShown(useSettingsStore((s) => s.swipeRightAction), archiveEnabled);
  const swipeMode = useSettingsStore((s) => s.swipeMode);
  const showAvatarsInJunk = useSettingsStore((s) => s.showAvatarsInJunk);
  const locale = useLocaleStore((s) => s.locale);
  const readingPane = useSettingsStore((s) => s.readingPane);
  // Where there is room a message opens next to the list, as in the Mail tab
  // (#97), and the reader keeps its minimum width there (#104). The Mail tab
  // has already docked the folder list or not (and waited for the reading
  // pane setting): `width` is the room right of it.
  const layout = mailLayoutFor({ ...useLayout(), hasSidebar: false }, readingPane, width);
  const focused = useIsFocused();
  const pane = useMessagePane(navigation, layout.isSplit, readingPane === 'off', focused);
  const { show: showInPane, close: closePane, openRef: paneRef, setActiveKey: setPaneActiveKey, place: placeInPane } = pane;
  const activePageRef = React.useRef<{ emailId: string; rowKey: string; index: number } | null>(null);

  const [emails, setEmails] = React.useState<UnifiedEmail[]>([]);
  const emailsRef = React.useRef(emails);
  emailsRef.current = emails;
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [loading, setLoading] = React.useState(true);
  const [loadingMore, setLoadingMore] = React.useState(false);
  // The next page could not be read and there is no other to go on with: the
  // end of the list offers Retry, as asking by itself would go on and on.
  const [moreFailed, setMoreFailed] = React.useState(false);
  const [opening, setOpening] = React.useState(false);
  const [searchInput, setSearchInput] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const positionsRef = React.useRef<Record<string, number>>({});
  const exhaustedRef = React.useRef<Record<string, true>>({});
  const hasMoreRef = React.useRef(false);
  // The view the rows on screen were read for.
  const shownOptsRef = React.useRef<object | null>(null);
  const loadSeq = React.useRef(0);
  const reloadTracker = React.useMemo(() => createUnifiedReloadTracker(), []);

  const accountById = React.useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );
  // Account-bounded by default (the active account + its shared/group
  // folders); every signed-in account only with the cross-account opt-in.
  // Keyed on the ids alone: opening a message of another account switches to
  // it, which refreshes the account objects (and, across accounts, changes
  // nothing the list depends on), and the list must not reload under the
  // message open next to it.
  const allAccountIds = accounts.map((a) => a.id).join('\n');
  const scopeAccountId = crossAccount ? null : activeAccountId;
  const accountIds = React.useMemo(() => {
    const ids = allAccountIds ? allAccountIds.split('\n') : [];
    if (!scopeAccountId) return ids;
    return ids.includes(scopeAccountId) ? [scopeAccountId] : ids;
  }, [allAccountIds, scopeAccountId]);

  const fetchOpts = React.useMemo(
    () => ({ includeGroup, query, role, view }),
    [includeGroup, query, role, view],
  );

  // Another account's mail starts at the top of the list, not at the offset
  // the last account's was left at.
  const listRef = React.useRef<FlatList<UnifiedEmail>>(null);
  React.useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [accountIds]);

  // A search page's highlights, once they land, while that search is still
  // the one on screen (a new load bumps `loadSeq`).
  const highlight = React.useCallback((result: UnifiedInboxResult, seq: number) => {
    void result.snippets?.then((batches) => {
      if (seq !== loadSeq.current) return;
      setEmails((prev) => withSearchSnippets(prev, batches, unifiedSnippetStamp));
    });
  }, []);

  // `quiet`: refresh the rows in place, without the pull-to-refresh spinner.
  // A quiet refresh fetches as many rows of each account as are loaded, so a
  // message open in the pane from a later page keeps its place.
  const load = React.useCallback(async (opts?: { quiet?: boolean }) => {
    const seq = ++loadSeq.current;
    const active = useAuthStore.getState().activeAccountId;
    reloadTracker.loaded([accountIds, fetchOpts], active, accountIds.some((id) => id !== active));
    if (!opts?.quiet) setLoading(true);
    const limit = unifiedPerAccountLimit(accountIds.length, PAGE_SIZE);
    const perTargetLimits = opts?.quiet ? positionsRef.current : undefined;
    try {
      const read = await fetchUnifiedInbox(accountIds, limit, { ...fetchOpts, positions: {}, perTargetLimits });
      if (seq !== loadSeq.current) return;
      const result = shownOptsRef.current === fetchOpts
        ? keepUnreachableAccounts({ emails: emailsRef.current, positions: positionsRef.current }, read)
        : read;
      shownOptsRef.current = fetchOpts;
      positionsRef.current = result.positions;
      exhaustedRef.current = result.exhausted ?? {};
      hasMoreRef.current = result.hasMore || (result !== read && hasMoreRef.current);
      setMoreFailed(false);
      setEmails(result.emails);
      setErrors(result.errors);
      highlight(result, seq);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [accountIds, fetchOpts, reloadTracker, highlight]);

  // A pull also brings a session that failed to come up back (#172).
  const pullRefresh = usePullRefresh(() => refreshWithSession(load));

  const loadMore = React.useCallback(async (retry = false) => {
    if (loading || loadingMore || !hasMoreRef.current || (moreFailed && !retry)) return;
    const seq = loadSeq.current;
    const asked = positionsRef.current;
    const askedExhausted = exhaustedRef.current;
    const exhaustedAccounts = new Set(Object.keys(askedExhausted).map((k) => k.split('|')[0]));
    const activeAccounts = fetchOpts.includeGroup
      ? accountIds.length
      : Math.max(1, accountIds.filter((id) => !exhaustedAccounts.has(id)).length);
    const limit = unifiedPerAccountLimit(activeAccounts, PAGE_SIZE);
    setLoadingMore(true);
    try {
      const result = await fetchUnifiedInbox(accountIds, limit, { ...fetchOpts, positions: asked, exhausted: askedExhausted });
      if (seq !== loadSeq.current) return;
      const failed = Object.keys(result.errors).length > 0;
      setMoreFailed(failed && !result.hasMore);
      hasMoreRef.current = result.hasMore || failed || positionsRef.current !== asked;
      const nextPositions = positionsAfterPage(asked, positionsRef.current, result.positions);
      const nextExhausted: Record<string, true> = { ...(result.exhausted ?? {}) };
      for (const key of Object.keys(positionsRef.current)) {
        if (positionsRef.current[key] !== asked[key]) delete nextExhausted[key];
      }
      positionsRef.current = nextPositions;
      exhaustedRef.current = nextExhausted;
      setEmails((prev) => {
        const seen = new Set(prev.map(rowKey));
        const merged = [...prev];
        for (const e of result.emails) if (!seen.has(rowKey(e))) merged.push(e);
        return merged.sort((a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime());
      });
      setErrors(result.errors);
      highlight(result, seq);
    } finally {
      setLoadingMore(false);
    }
  }, [accountIds, fetchOpts, loading, loadingMore, moreFailed, highlight]);

  // Reload whenever the inputs change, and on coming back into focus only
  // when something may have changed meanwhile (a message read or deleted in
  // the thread screen); see createUnifiedReloadTracker.
  useFocusEffect(
    React.useCallback(() => {
      if (reloadTracker.focus([accountIds, fetchOpts], useAuthStore.getState().activeAccountId)) {
        void load();
      }
      return () => reloadTracker.blur();
    }, [load, accountIds, fetchOpts, reloadTracker]),
  );
  React.useEffect(() => {
    const offEmail = onStateChangeType('Email', () => {
      if (reloadTracker.changeArrived()) void load();
      // With a message open in the pane the list never loses focus, so there is
      // no coming back to reload on: show a read, move or delete at once.
      else if (paneRef.current) void load({ quiet: true });
    });
    // The event stream is closed in the background: changes made meanwhile
    // are never reported.
    const appState = AppState.addEventListener('change', (next) => {
      if (next === 'background') reloadTracker.markStale();
    });
    return () => {
      offEmail();
      appState.remove();
    };
  }, [load, reloadTracker, paneRef]);

  // Another view (unified folder, cross view, account scope): its rows have
  // nothing to do with the message on show.
  React.useEffect(() => {
    activePageRef.current = null;
    closePane();
  }, [role, view, crossAccount, closePane]);

  const openLinked = React.useCallback((message: LinkedMessage) => {
    if (!layout.isSplit) {
      navigation.navigate('EmailThread', message);
      return;
    }
    const active = useAuthStore.getState().activeAccountId;
    const rows = emailsRef.current;
    const index = linkedRowIndex(rows, message, unifiedRowAccount(active));
    const row = index >= 0 ? rows[index] : null;
    activePageRef.current = row ? { emailId: row.id, rowKey: rowKey(row), index } : null;
    showInPane({
      params: message.emailIds ? message : { ...message, emailIds: [message.emailId] },
      rowKey: row ? rowKey(row) : '',
      index: row ? index : -1,
    });
  }, [layout.isSplit, navigation, showInPane]);
  useLinkedMessage(focused, openLinked);

  React.useEffect(() => {
    const current = paneRef.current;
    if (!current) return;
    const accountOf = unifiedRowAccount(useAuthStore.getState().activeAccountId);
    if (current.index < 0) {
      const index = linkedRowIndex(emails, current.params, accountOf);
      if (index < 0) return;
      const key = rowKey(emails[index]);
      activePageRef.current = { emailId: emails[index].id, rowKey: key, index };
      placeInPane(index, key);
      return;
    }
    const activeId = activePageRef.current?.emailId ?? current.params.emailId;
    const index = linkedRowIndex(emails, { emailId: activeId, jmapAccountId: current.params.jmapAccountId }, accountOf);
    if (index >= 0) {
      activePageRef.current = { emailId: activeId, rowKey: rowKey(emails[index]), index };
    }
  }, [emails, paneRef, placeInPane]);

  // Search on submit / after a pause (2+ chars), like the folder list.
  React.useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === query) return;
    if (trimmed.length > 0 && trimmed.length < 2) return;
    const id = setTimeout(() => setQuery(trimmed), 600);
    return () => clearTimeout(id);
  }, [searchInput, query]);

  // `rows` is the list the message is in, for the viewer's pager.
  const openRow = React.useCallback(
    (email: UnifiedEmail, rows: UnifiedEmail[]) => {
      if (opening) return;
      setOpening(true);
      // The thread screen marks it read: show that when coming back.
      if (!email.keywords?.$seen) reloadTracker.markStale();
      void (async () => {
        try {
          const auth = useAuthStore.getState();
          if (auth.activeAccountId !== email.sourceAccountId) {
            // The viewer in the pane reads the active account: never let it
            // show the open message against the next one's account.
            closePane();
            await switchAccount(email.sourceAccountId);
            if (useAuthStore.getState().activeAccountId !== email.sourceAccountId) return;
          }
          // Page over the rows of the same account the user is looking at
          // (ids are only unique per JMAP account, so never mix accounts).
          const pages = rows
            .filter((e) => e.sourceAccountId === email.sourceAccountId && e.jmapAccountId === email.jmapAccountId);
          // Group/shared messages live under another JMAP account in the
          // same session; pass it so the thread opens against the right one.
          const jmapAccountId = email.isShared ? email.jmapAccountId : undefined;
          // The viewer paints these rows' headers, and starts on the body now.
          rememberRows(pages, jmapAccountId);
          prefetchMessage(email, jmapAccountId);
          const params = {
            emailId: email.id,
            threadId: email.threadId,
            subject: email.subject,
            jmapAccountId,
            emailIds: pages.map((e) => e.id),
          };
          if (layout.isSplit) {
            const index = Math.max(0, rows.indexOf(email));
            activePageRef.current = { emailId: email.id, rowKey: rowKey(email), index };
            showInPane({ params, rowKey: rowKey(email), index });
          } else {
            navigation.navigate('EmailThread', params);
          }
        } finally {
          setOpening(false);
        }
      })();
    },
    [opening, switchAccount, navigation, reloadTracker, layout.isSplit, showInPane, closePane],
  );
  const onOpen = (email: UnifiedEmail) => openRow(email, emails);

  // The message in the pane left the list (deleted, archived, moved, marked
  // spam): drop its row and show the nearest one of the same account, as the
  // viewer's Prev/Next do. Moving on to another account's message would switch
  // the active account while the viewer's action may still be under way.
  const showNextAfterRemoval = React.useCallback((removedEmailId?: string, alsoRemoved: string[] = []) => {
    const current = paneRef.current;
    if (!current) return;
    const active = useAuthStore.getState().activeAccountId;
    const { rows, next } = removeUnifiedPaneRow(emailsRef.current, current, active, rowKey, removedEmailId, activePageRef.current, alsoRemoved);
    activePageRef.current = null;
    positionsRef.current = shiftPositions(positionsRef.current, emailsRef.current.filter((e) => !rows.includes(e)), -1);
    setEmails(rows);
    if (next && !returnToListAfterAction(true)) openRow(next, rows);
    else closePane();
  }, [paneRef, openRow, closePane]);

  const onPaneActiveChange = React.useCallback((id: string) => {
    const active = useAuthStore.getState().activeAccountId;
    const jmapAccountId = paneRef.current?.params.jmapAccountId;
    const accountOf = unifiedRowAccount(active);
    const index = linkedRowIndex(emailsRef.current, { emailId: id, jmapAccountId }, accountOf);
    if (index >= 0) {
      const key = rowKey(emailsRef.current[index]);
      activePageRef.current = { emailId: id, rowKey: key, index };
      setPaneActiveKey(key);
    } else {
      if (activePageRef.current?.emailId !== id) activePageRef.current = null;
      setPaneActiveKey(null);
    }
  }, [paneRef, setPaneActiveKey]);

  // ── Actions (routed to each message's own account) ────────────────────
  const removeRows = (targets: UnifiedEmail[]) => {
    positionsRef.current = shiftPositions(positionsRef.current, targets, -1);
    const gone = new Set(targets.map(rowKey));
    setEmails((prev) => prev.filter((e) => !gone.has(rowKey(e))));
  };
  const patchRows = (targets: UnifiedEmail[], patch: Record<string, boolean | null>) => {
    const keys = new Set(targets.map(rowKey));
    setEmails((prev) => prev.map((e) => {
      if (!keys.has(rowKey(e))) return e;
      const keywords = { ...e.keywords };
      for (const [k, v] of Object.entries(patch)) {
        if (v) keywords[k] = true;
        else delete keywords[k];
      }
      return { ...e, keywords };
    }));
  };
  const markPaneRowUnread = React.useCallback((emailId: string) => {
    const active = useAuthStore.getState().activeAccountId;
    const jmapAccountId = paneRef.current?.params.jmapAccountId;
    const index = linkedRowIndex(emailsRef.current, { emailId, jmapAccountId }, unifiedRowAccount(active));
    const row = index >= 0 ? emailsRef.current[index] : undefined;
    if (!row) return undefined;
    patchRows([row], { $seen: null });
    return () => patchRows([row], { $seen: true });
  }, [paneRef]);
  const fail = (err: unknown) => {
    const message = err instanceof UnifiedActionError
      ? err.failures.map((f) => {
        const account = accountById.get(f.accountId);
        return `${f.sharedLabel ?? (account?.displayName || account?.email || f.accountId)}: ${f.message}`;
      }).join('\n')
      : err instanceof Error ? err.message : String(err);
    Alert.alert(t('email_list.error', 'Error'), message);
    if (err instanceof UnifiedActionError && shownOptsRef.current === fetchOpts) {
      const failed = err.failures.flatMap((f) => f.emails);
      const back = putBackRows({ emails: emailsRef.current, positions: positionsRef.current }, failed, (e) => (
        view === 'unread' ? !e.keywords?.$seen : view === 'starred' ? !!e.keywords?.$flagged : true
      ));
      positionsRef.current = back.positions;
      // The load below may read the rows before they are drawn.
      emailsRef.current = back.emails;
      setEmails(back.emails);
    }
    void load();
  };

  // A message read leaves All unread and one unstarred leaves All starred on
  // the server, though its row stays on screen until the next load.
  const setRead = (targets: UnifiedEmail[], read: boolean) => {
    if (view === 'unread') {
      const changed = targets.filter((e) => !!e.keywords?.$seen !== read);
      positionsRef.current = shiftPositions(positionsRef.current, changed, read ? -1 : 1);
    }
    patchRows(targets, { $seen: read ? true : null });
    patchUnifiedKeywords(targets, { $seen: read ? true : null }).catch(fail);
  };
  const setStarred = (targets: UnifiedEmail[], starred: boolean) => {
    if (view === 'starred') {
      const changed = targets.filter((e) => !!e.keywords?.$flagged !== starred);
      positionsRef.current = shiftPositions(positionsRef.current, changed, starred ? 1 : -1);
    }
    patchRows(targets, { $flagged: starred ? true : null });
    patchUnifiedKeywords(targets, { $flagged: starred ? true : null }).catch(fail);
  };
  // Resolve whether the messages went: a confirm can say no.
  const archive = async (targets: UnifiedEmail[]): Promise<boolean> => {
    if (!(await confirmMailRemoval('archive', targets.length, t))) return false;
    removeRows(targets);
    moveUnifiedEmails(targets, 'archive').catch(fail);
    return true;
  };
  const toInbox = (targets: UnifiedEmail[]) => {
    removeRows(targets);
    moveUnifiedEmails(targets, 'inbox', { from: 'archive' }).catch(fail);
  };
  const spam = (targets: UnifiedEmail[]) => {
    removeRows(targets);
    moveUnifiedEmails(targets, role === 'junk' ? 'inbox' : 'junk', {
      markRead: role !== 'junk' && deleteAction === 'trash-and-read',
    }).catch(fail);
  };
  const remove = async (targets: UnifiedEmail[]): Promise<boolean> => {
    const foreverCount = await unifiedPermanentDeleteCount(targets, {
      permanent: deleteAction === 'permanent',
      permanentlyDeleteJunk,
      viewedRole: role,
    });
    if (foreverCount > 0) {
      if (!(await confirmPermanentDelete(foreverCount, t))) return false;
    } else if (!(await confirmMailRemoval('delete', targets.length, t))) {
      return false;
    }
    removeRows(targets);
    deleteUnifiedEmails(targets, {
      permanent: deleteAction === 'permanent',
      permanentlyDeleteJunk,
      viewedRole: role,
      markRead: deleteAction === 'trash-and-read',
    }).catch(fail);
    return true;
  };

  const handleSwipe = (email: UnifiedEmail, action: SwipeAction) => {
    switch (action) {
      case 'archive':
        if (!archiveEnabled) break;
        if (role === 'archive') toInbox([email]);
        else void archive([email]);
        break;
      case 'delete': void remove([email]); break;
      case 'spam': if (role !== 'sent' && role !== 'drafts') spam([email]); break;
      case 'read': setRead([email], !email.keywords?.$seen); break;
      case 'star': setStarred([email], !email.keywords?.$flagged); break;
      case 'pin':
        patchRows([email], { $pinned: email.keywords?.$pinned ? null : true });
        patchUnifiedKeywords([email], { $pinned: email.keywords?.$pinned ? null : true }).catch(fail);
        break;
      default: break;
    }
  };

  const selectionMode = selected.size > 0;
  const rowHoverListProps = useRowHoverList(emails);
  const prefetchListProps = useMessagePrefetch<UnifiedEmail>((email) => (
    isDraftEmail(email) || email.sourceAccountId !== activeAccountId
      ? null
      : { id: email.id, accountId: email.isShared ? email.jmapAccountId : undefined }
  ));
  // No quick actions while rows are being picked: a click picks the row. No
  // Archive on a row whose account has no Archive folder.
  const hoverActionsFor = (email: UnifiedEmail): RowHoverAction[] => (selectionMode
    ? []
    : rowHoverActions(archiveEnabled && role !== 'archive' && unifiedCanArchive(email)));
  const selectedEmails = React.useMemo(
    () => emails.filter((e) => selected.has(rowKey(e))),
    [emails, selected],
  );
  const dragSelection = useDragSelection(
    listRef, emails, rowKey, selected, setSelected, JSON.stringify([accountIds, fetchOpts]),
    rowHoverListProps.onScroll,
  );
  const toggleSelect = (email: UnifiedEmail) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const key = rowKey(email);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };
  const clearSelection = React.useCallback(() => setSelected(new Set()), []);
  // Back first leaves the selection, then the search, as in the folder list;
  // then it leads to the folder this view was opened over.
  const backStep = listBackStep({ selecting: selected.size > 0, searching: searchInput.length > 0 || query.length > 0 });
  const handleBack = React.useCallback(() => {
    if (backStep === 'clear-selection') {
      clearSelection();
    } else if (backStep === 'clear-search') {
      setSearchInput('');
      setQuery('');
    } else {
      showMailFolders();
    }
  }, [backStep, clearSelection]);
  useBackWhileFocused(true, handleBack);
  const allRead = selectedEmails.length > 0 && selectedEmails.every((e) => !!e.keywords?.$seen);
  const allStarred = selectedEmails.length > 0 && selectedEmails.every((e) => !!e.keywords?.$flagged);

  const errorCount = Object.keys(errors).length;
  const showRecipient = role === 'sent' || role === 'drafts';
  const canEmpty = !view && (role === 'trash' || role === 'junk') && emails.length > 0;
  const onEmpty = () => {
    const emptied = role === 'junk' ? 'junk' : 'trash';
    Alert.alert(
      t('email_list.empty_folder.confirm_title', 'Empty folder'),
      t('email_list.empty_folder.confirm_message', 'All emails in this folder will be permanently deleted. This action cannot be undone.'),
      [
        { text: t('common.cancel', 'Cancel'), style: 'cancel' },
        {
          text: t('email_list.empty_folder.confirm_button', 'Empty folder'),
          style: 'destructive',
          onPress: () => {
            void emptyUnifiedRole(accountIds, emptied, { includeGroup })
              .then(({ failed }) => {
                if (failed > 0) toast.error(t('mailbox_context_menu.toast_error_empty', 'Failed to empty folder'));
              })
              .catch(() => toast.error(t('mailbox_context_menu.toast_error_empty', 'Failed to empty folder')))
              .finally(() => { void load(); });
          },
        },
      ],
    );
  };
  const formatAddress = useOwnDomainAddress();
  const internalDomains = useInternalMailDomains();
  const title = view
    ? t(`sidebar.unified_all_${view === 'all' ? 'mail' : view}`, { all: 'All mail', unread: 'All unread', starred: 'All starred' }[view])
    : role === 'inbox'
      ? t('sidebar.unified_inbox', 'All inboxes')
      : t(`sidebar.unified_${role}`, `All ${role}`);

  const renderItem = ({ item }: { item: UnifiedEmail }) => {
    const acc = accountById.get(item.sourceAccountId);
    const unread = !item.keywords?.$seen;
    const starred = !!item.keywords?.$flagged;
    const isSelected = selected.has(rowKey(item));
    const isActive = layout.isSplit && pane.activeKey === rowKey(item);
    // Sent and Drafts rows show the recipient: the check says nothing about them.
    const verification = showRecipient ? null : senderWarningOf(item);
    const rowName = senderName(item, showRecipient, t('email_viewer.unknown_sender', 'Unknown'), formatAddress);
    const selectLabel = t('email_list.batch_actions.select_row', 'Select {sender}: {subject}', {
      sender: rowName,
      subject: subjectLine(item.subject) || t('email_viewer.no_subject', '(No Subject)'),
    });
    return (
      <SwipeableRow
        leftAction={selectionMode ? 'none' : swipeLeftAction}
        rightAction={selectionMode ? 'none' : swipeRightAction}
        mode={swipeMode}
        context={{ unread, starred, pinned: !!item.keywords?.$pinned, inJunk: role === 'junk', inArchive: role === 'archive' }}
        onAction={(action) => handleSwipe(item, action)}
      >
        <RowHoverActions
          actions={hoverActionsFor(item)}
          unread={unread}
          starred={starred}
          onAction={(action) => handleSwipe(item, action)}
        >
          {(hovered) => (
            <Pressable
              onPress={() => (selectionMode ? toggleSelect(item) : onOpen(item))}
              onLongPress={() => toggleSelect(item)}
              delayLongPress={300}
              unstable_pressDelay={ROW_PRESS_DELAY_MS}
              style={({ pressed }) => [
                styles.row,
                { paddingVertical: density.rowPaddingVertical, gap: density.rowGap },
                hovered && styles.rowHovered,
                pressed && styles.rowPressed,
                isActive && styles.rowActive,
                isSelected && styles.rowSelected,
              ]}
            >
              {unread && (
                <View
                  style={[
                    styles.unreadDot,
                    { top: density.rowPaddingVertical + (density.showAvatar ? componentSizes.avatarMd : 18) / 2 - 4 },
                  ]}
                />
              )}
              {selectionMode && !density.showAvatar && (
                <View style={styles.checkbox}>
                  {isSelected ? <SquareCheck size={16} color={c.primary} /> : <Square size={16} color={c.textMuted} />}
                </View>
              )}
              {!density.showAvatar && !selectionMode && (
                // Extra compact has no avatar: the row's left edge picks it instead (#91).
                <Pressable
                  onPress={() => toggleSelect(item)}
                  style={styles.selectGutter}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: isSelected }}
                  accessibilityLabel={selectLabel}
                  testID="unified-row-select-gutter"
                />
              )}
              {density.showAvatar && <Pressable
                // A tap on the avatar picks the row and starts selection mode,
                // like a long press (#91).
                onPress={() => toggleSelect(item)}
                hitSlop={4}
                style={styles.avatarWrap}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: isSelected }}
                accessibilityLabel={selectLabel}
                testID="unified-row-avatar"
              >
                {isSelected ? (
                  <View style={styles.selectedAvatarCircle}>
                    <Check size={20} color={c.primaryForeground} strokeWidth={2.5} />
                  </View>
                ) : (
                  <SenderAvatar
                    name={rowName}
                    email={showRecipient ? item.to?.[0]?.email : item.from?.[0]?.email}
                    size={componentSizes.avatarMd}
                    disableImages={role === 'junk' && !showAvatarsInJunk}
                    senderWarning={verification ? describeSenderVerification(verification, t).label : undefined}
                    brandDomain={showRecipient ? undefined : brandIndicatorDomain(item, internalDomains, item.sourceAccountId ?? activeAccountId)}
                  />
                )}
                {acc && accountIds.length > 1 && (
                  <View style={[styles.accountDot, { backgroundColor: acc.avatarColor }]} />
                )}
              </Pressable>}
              <View style={styles.content}>
                <View style={styles.line}>
                  <Text style={[styles.sender, dyn.bodyMedium, unread && styles.bold]} numberOfLines={1}>
                    {senderName(item, showRecipient, t('email_viewer.unknown_sender', 'Unknown'), formatAddress)}
                  </Text>
                  {starred && <Star size={12} color={c.starred} fill={c.starred} />}
                  {item.hasAttachment && <Paperclip size={12} color={c.textMuted} />}
                  <Text style={[styles.time, dyn.caption]}>{formatListDate(item.receivedAt, { dateFormat, dateLocale, timeFormat, locale, t })}</Text>
                </View>
                <Text style={[styles.subject, dyn.body, unread && styles.bold]} numberOfLines={1}>
                  {item.searchSnippet?.subject
                    ? <SearchSnippetText snippet={item.searchSnippet.subject} />
                    : subjectLine(item.subject) || t('email_viewer.no_subject', '(No Subject)')}
                </Text>
                <View style={styles.line}>
                  {acc && accountIds.length > 1 && (
                    <Text style={styles.account} numberOfLines={1}>
                      {acc.email || acc.username}
                    </Text>
                  )}
                  {item.isShared && (
                    <View style={styles.sharedBadge}>
                      <Text style={styles.sharedBadgeText} numberOfLines={1}>
                        {item.sharedLabel || t('sidebar.shared', 'Shared')}
                      </Text>
                    </View>
                  )}
                  {item.sourceFolder && (
                    <View style={styles.sharedBadge}>
                      <Folder size={12} color={c.mutedForeground} />
                      <Text style={styles.sharedBadgeText} numberOfLines={1}>{item.sourceFolder}</Text>
                    </View>
                  )}
                </View>
                {/* Same settings as the folder list: preview on/off, density, text size. */}
                {(item.searchSnippet?.preview || item.preview) && showPreview && density.showPreview ? (
                  <Text style={[styles.preview, dyn.body]} numberOfLines={2}>
                    {item.searchSnippet?.preview
                      ? <SearchSnippetText snippet={item.searchSnippet.preview} />
                      : singleLine(cleanPreview(item.preview))}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          )}
        </RowHoverActions>
      </SwipeableRow>
    );
  };

  const searchPill = (compact: boolean) => (
    <MailSearchPill
      value={searchInput}
      onChangeText={setSearchInput}
      onSubmit={() => setQuery(searchInput.trim())}
      onClear={() => { setSearchInput(''); setQuery(''); }}
      compact={compact}
    />
  );

  const listColumn = (
    <>
      {selectionMode ? (
        <View style={besideControls(styles.header)}>
          <Pressable
            onPress={clearSelection}
            style={styles.headerBtn}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('email_list.batch_actions.clear_selection', 'Clear selection')}
          >
            <X size={20} color={c.text} />
          </Pressable>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {t('email_list.batch_actions.selected_messages', '{count, plural, one {1 email} other {# emails}} selected', { count: selected.size })}
          </Text>
          <Pressable
            onPress={() => { setStarred(selectedEmails, !allStarred); clearSelection(); }}
            style={styles.headerBtn}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={allStarred ? t('context_menu.unstar', 'Unstar') : t('context_menu.star', 'Star')}
          >
            <Star size={20} color={allStarred ? c.starred : c.text} fill={allStarred ? c.starred : 'transparent'} />
          </Pressable>
          <Pressable
            onPress={() => { setRead(selectedEmails, !allRead); clearSelection(); }}
            style={styles.headerBtn}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={allRead
              ? t('email_list.batch_actions.mark_unread', 'Mark as unread')
              : t('email_list.batch_actions.mark_read', 'Mark as read')}
          >
            {allRead ? <MailIcon size={20} color={c.text} /> : <MailOpen size={20} color={c.text} />}
          </Pressable>
          {role !== 'sent' && role !== 'drafts' && (
            <Pressable
              onPress={() => { spam(selectedEmails); clearSelection(); }}
              style={styles.headerBtn}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={role === 'junk' ? t('context_menu.not_spam', 'Not spam') : t('context_menu.mark_as_spam', 'Report spam')}
            >
              {role === 'junk' ? <ShieldCheck size={20} color={c.text} /> : <ShieldAlert size={20} color={c.text} />}
            </Pressable>
          )}
          {archiveEnabled && role !== 'archive' && (
            <Pressable
              onPress={() => { void archive(selectedEmails).then((done) => { if (done) clearSelection(); }); }}
              style={styles.headerBtn}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('context_menu.archive', 'Archive')}
            >
              <Archive size={20} color={c.text} />
            </Pressable>
          )}
          <Pressable
            onPress={() => { void remove(selectedEmails).then((done) => { if (done) clearSelection(); }); }}
            style={styles.headerBtn}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('email_list.batch_actions.delete', 'Delete')}
          >
            <Trash2 size={20} color={c.text} />
          </Pressable>
        </View>
      ) : !layout.isSplit ? (
        <MailPhoneHeader
          sidebarDocked={sidebarDocked}
          onOpenDrawer={openMailDrawer}
          action={opening ? {
            icon: <ActivityIndicator size="small" color={c.primary} />,
            label: t('email_list.loading', 'Loading…'),
            onPress: () => undefined,
            disabled: true,
          } : canEmpty ? {
            // All Trash / All Junk: empty that folder in every account the view
            // covers, after one confirm (webmail #1540).
            icon: <TrashX size={20} color={c.text} />,
            label: t('mailbox_context_menu.empty_folder', 'Empty folder'),
            onPress: onEmpty,
            testID: 'unified-empty',
          } : undefined}
        >
          {searchPill(true)}
        </MailPhoneHeader>
      ) : (
        <View style={besideControls([styles.header, sidebarDocked && styles.headerWithoutMenu])}>
          {!sidebarDocked && (
            <HeaderMenuButton
              onPress={() => openMailDrawer(false)}
              accessibilityLabel={t('sidebar.mobile.toggle_menu', 'Toggle menu')}
            />
          )}
          <Text style={styles.headerTitle} numberOfLines={1}>{title}</Text>
          {canEmpty && (
            <Pressable
              onPress={onEmpty}
              style={styles.headerBtn}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('mailbox_context_menu.empty_folder', 'Empty folder')}
              testID="unified-empty"
            >
              <TrashX size={20} color={c.text} />
            </Pressable>
          )}
          {opening && (
            <View style={styles.headerBtn}>
              <ActivityIndicator size="small" color={c.primary} />
            </View>
          )}
        </View>
      )}

      {!selectionMode && (layout.isSplit
        ? <View style={styles.searchBar}>{searchPill(false)}</View>
        : <MailListSubheader title={title} />)}

      {errorCount > 0 && (
        <View style={styles.errorBanner}>
          <AlertTriangle size={14} color={c.error} />
          <Text style={styles.errorBannerText} numberOfLines={2}>
            {t('unified_mailbox.accounts_failed', '{count, plural, one {# account could not be loaded} other {# accounts could not be loaded}}', { count: errorCount })}
            {': '}
            {Object.values(errors)[0]}
          </Text>
        </View>
      )}

      {loading && emails.length === 0 ? (
        <View style={styles.center}>
          <ActivityIndicator color={c.primary} />
          <Text style={styles.loadingText}>{t('email_list.loading', 'Loading…')}</Text>
        </View>
      ) : emails.length === 0 ? (
        <View style={styles.center}>
          <Text style={styles.loadingText}>
            {query ? t('email_list.no_search_results', 'No emails found') : t('email_list.no_emails', 'No emails')}
          </Text>
        </View>
      ) : (
        <SwipeLockedFlatList
          ref={listRef}
          data={emails}
          keyExtractor={rowKey}
          renderItem={renderItem}
          ItemSeparatorComponent={() => <View style={styles.separator} />}
          refreshing={pullRefresh.refreshing}
          onRefresh={pullRefresh.onRefresh}
          onEndReached={() => { void loadMore(); }}
          onEndReachedThreshold={0.3}
          ListFooterComponent={loadingMore ? <ActivityIndicator style={{ padding: spacing.md }} color={c.primary} /> : moreFailed ? (
            <Pressable style={styles.retryMore} onPress={() => { void loadMore(true); }} accessibilityRole="button">
              <Text style={styles.retryMoreText}>{t('common.retry', 'Retry')}</Text>
            </Pressable>
          ) : null}
          contentContainerStyle={styles.listContent}
          {...rowHoverListProps}
          {...dragSelection}
          {...prefetchListProps}
        />
      )}
      <ComposeFab onPress={onComposePress} split={layout.isSplit} />
    </>
  );

  if (!layout.isSplit) {
    return (
      <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
        {listColumn}
      </SafeAreaView>
    );
  }
  // The viewer keeps clear of the top and right edges itself.
  return (
    <View style={[styles.container, styles.split]}>
      <SafeAreaView style={[styles.listPane, { width: layout.listWidth }]} edges={['top', 'left']}>
        {listColumn}
      </SafeAreaView>
      <View style={styles.detailPane}>
        <MessagePane
          message={pane.open}
          navigation={navigation}
          onRemoved={showNextAfterRemoval}
          onReplace={pane.replace}
          onActiveChange={onPaneActiveChange}
          onFollow={pane.follow}
          onCompose={pane.settleAction}
          onClose={closePane}
          onMarkedUnread={markPaneRowUnread}
        />
      </View>
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: c.background },
    split: { flexDirection: 'row' },
    listPane: { borderRightWidth: 1, borderRightColor: c.border },
    detailPane: { flex: 1 },
    header: { ...screenHeaderRow, borderBottomWidth: 1, borderBottomColor: c.border, gap: spacing.sm },
    // With the sidebar docked the title starts the row, off the edge.
    headerWithoutMenu: { paddingLeft: spacing.lg },
    headerBtn: {
      width: 40, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md,
    },
    headerTitle: { ...typography.h3, color: c.text, flex: 1 },
    searchBar: { flexDirection: 'row', marginHorizontal: spacing.lg, marginVertical: spacing.sm },
    errorBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      backgroundColor: c.errorBg,
    },
    errorBannerText: { ...typography.caption, color: c.error, flex: 1 },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
    loadingText: { ...typography.body, color: c.textSecondary },
    retryMore: { minHeight: componentSizes.buttonLg, alignItems: 'center', justifyContent: 'center' },
    retryMoreText: { ...typography.bodyMedium, color: c.primary },
    separator: { height: StyleSheet.hairlineWidth, backgroundColor: c.border },
    listContent: { paddingBottom: LIST_BOTTOM_CLEARANCE },
    row: {
      flexDirection: 'row',
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      backgroundColor: c.background,
    },
    // Under a mouse pointer.
    rowHovered: { backgroundColor: c.muted },
    rowPressed: { backgroundColor: c.surfaceHover },
    rowSelected: { backgroundColor: c.selection },
    // The message open in the pane, as in the folder list.
    rowActive: {
      backgroundColor: c.selection,
      borderLeftWidth: 2,
      borderLeftColor: c.primary,
      paddingLeft: spacing.lg - 2,
    },
    checkbox: { width: 16, height: componentSizes.avatarMd, alignItems: 'center', justifyContent: 'center' },
    // Same unread indicator as the mailbox list (and the webmail): an 8px
    // filled circle in the start gutter (#27). Anchored on the row's *first*
    // line — top padding + half an avatar — because centring it on the row
    // drops it a full line below the avatar it reads as a column with.
    unreadDot: {
      position: 'absolute',
      left: 4,
      top: spacing.md + componentSizes.avatarMd / 2 - 4,
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: c.unread,
    },
    avatarWrap: { position: 'relative' },
    selectedAvatarCircle: {
      width: componentSizes.avatarMd,
      height: componentSizes.avatarMd,
      borderRadius: radius.full,
      backgroundColor: c.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    // A strip over the row's left padding (extra compact, no avatar).
    selectGutter: { position: 'absolute', left: 0, top: 0, bottom: 0, width: spacing.lg + spacing.sm, zIndex: 1 },
    accountDot: {
      position: 'absolute',
      right: -2, bottom: -2,
      width: 12, height: 12,
      borderRadius: 6,
      borderWidth: 2,
      borderColor: c.background,
    },
    content: { flex: 1, minWidth: 0, gap: 1 },
    line: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    sender: { ...typography.bodyMedium, color: c.text, flex: 1 },
    bold: { fontWeight: '700' },
    time: { ...typography.caption, color: c.textMuted },
    subject: { ...typography.body, color: c.text },
    account: { ...typography.caption, color: c.textMuted },
    sharedBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 3,
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: radius.full,
      backgroundColor: c.muted,
      maxWidth: 140,
    },
    sharedBadgeText: { fontSize: 12, color: c.mutedForeground },
    preview: { ...typography.caption, color: c.textMuted },
  });
}
