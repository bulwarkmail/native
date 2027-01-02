import React from 'react';
import {
  View, Text, StyleSheet, ScrollView, Pressable, ActivityIndicator,
  Modal, useWindowDimensions, Animated, Easing, Alert,
  Keyboard, Dimensions, Platform, PixelRatio, I18nManager,
} from 'react-native';
import type { LayoutChangeEvent, NativeSyntheticEvent, NativeScrollEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SafeAreaView, useHeaderBesideWindowControls, useHeaderLeading } from '../lib/window-controls';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import {
  ArrowLeft, Star, Trash2, MoreVertical, Reply, ReplyAll, Forward,
  ChevronLeft, ChevronRight, ChevronDown, ChevronUp, Archive, Mail, MailOpen,
  FolderInput, ShieldAlert, ShieldCheck, X, Check,
  Code, Download, Tag, Sun, Moon, FileText, Type,
  MailForward, Printer, FishHook, FilterCog, User, Restore,
} from '../components/icons';
import { ReaderActionBar, ReaderLabelMode } from '../components/ReaderActionBar';
import { pickEmailBody } from '../lib/email-body';
import { confirmMailRemoval } from '../lib/mail-removal-confirm';
import { pageAfterRemoval, returnToListAfterAction } from '../lib/return-to-list';
import { useTagUndoGroup } from '../lib/tag-undo-group';
import { cardReplyActions } from '../lib/thread-card-actions';
import { NewTagRow } from '../components/NewTagRow';
import { QuickRuleSheet } from '../components/filters/QuickRuleSheet';
import { isSieveSupported } from '../api/sieve';
import { assertSignedIn, signedInLogin, type SignedInLogin } from '../api/signed-in-login';
import { spacing, radius, typography, typography as tokenTypography, componentSizes, type ThemePalette } from '../theme/tokens';
import { useTypography } from '../theme/dynamic';
// The user's text size (Settings > Accessibility), as the list has it.
type ScaledTypography = ReturnType<typeof useTypography>;
import { useColors, useResolvedTheme } from '../theme/colors';
import { MoveSheet } from '../components/MoveSheet';
import { MountWhenOpened } from '../components/MountWhenOpened';
import { usePrepareBody } from '../lib/use-prepare-body';
import { useTransitionEnded } from '../lib/use-transition-ended';
import { ThreadMessageCard, ThreadCardPlaceholder } from '../components/email/ThreadMessageCard';
import { QuickReplyBox } from '../components/email/QuickReplyBox';
import { AddressActionSheet } from '../components/email/AddressActionSheet';
import SenderAvatar from '../components/SenderAvatar';
import Button from '../components/Button';
import { OfflineBanner } from '../components/OfflineBanner';
import { useAccountStore } from '../stores/account-store';
import { useAuthStore } from '../stores/auth-store';
import { useNetworkStore } from '../stores/network-store';
import { viewerLoadFailure } from '../lib/friendly-error';
import { cleanPreview } from '../lib/preview-text';
import { formatListDate } from '../lib/date-format';
import { useEmailStore, effectiveFolderScope, listedAccountId, listRowsOfAccount } from '../stores/email-store';
import { toast } from '../stores/toast-store';
import {
  useSettingsStore,
  REPLY_QUICK_ACTIONS,
  type QuickAction,
} from '../stores/settings-store';
import { usePolicyFeature, usePolicyStore } from '../stores/policy-store';
import { isReportable, phishingReportSetup } from '../lib/phishing-report';
import { reportEmailAsPhishing } from '../lib/phishing-report-flow';
import { loadTrashOrigins, restoreTarget } from '../lib/trash-origin';
import { bottomQuickActionsFor } from '../lib/swipe-actions';
import {
  destroyEmails as apiDestroyEmails,
  markAsSpam as apiMarkAsSpam,
  patchKeywordsForEmails,
  restoreEmailMailboxes,
  undoSpam as apiUndoSpam,
} from '../api/email';
import {
  holdDetails, loadDetail, loadDetails, loadThread, patchDetail, peekDetail, peekRow, peekThread, subscribeEmailCache,
  EmailNotFoundError, type FlagsHint,
} from '../lib/email-detail-cache';
import { shareEmailEml } from '../lib/email-export';
import { buildPrintDocument, isPrintingAllowed, printableBody, printDocument } from '../lib/print-message';
import { formatFullDateTime } from '../lib/email-date';
import { useKeywordsStore, useAccountKeywordDefs, keywordToken, type KeywordDef } from '../stores/keywords-store';
import { useSheetDrag } from '../lib/use-sheet-drag';
import { useKeyboardObstruction } from '../lib/use-keyboard-obstruction';
import { layoutFor, useLayout, useMeasuredMailContentWidth } from '../lib/use-layout';
import { READING_CARD_GUTTER, mailTextFactor, readingLayout } from '../lib/mail-reading';
import { useLocaleStore } from '../stores/locale-store';
import {
  findArchiveMailbox, findTrashMailbox, mailboxesOfAccount, mailboxOfEmail,
} from '../lib/mailbox-tree';
import { deletePolicyFor, destroysOnDelete, partitionDelete } from '../lib/delete-messages';
import { listFolder, rowMessages } from '../lib/conversation-row';
import { replyComposeParams } from '../lib/reply-compose';
import { heldReplyDraftContext, prepareReplyDrafts, resumableReplyDraftIds } from '../lib/reply-draft-resume';
import { singleLine, subjectLine } from '../lib/single-line';
import { shownName } from '../lib/bidi';
import { buildForwardAsAttachmentPayload } from '../lib/forward-as-attachment';
import { replyActionToHandBack, useReplyAction } from '../lib/reply-action';
import { PAGER_SETTLE_MS, pageAfterScroll, pagerWindow, viewerInstance, viewerPages, type ViewerInstance } from '../lib/viewer-pages';
import { accountScopedId, quickReplyTarget } from '../lib/thread-utils';
import { scheduledEmailIdsInThread } from '../api/thread-scheduled';
import { useProtectedSubject } from '../components/email/use-secure-message';
import type { Email, EmailAddress, Identity } from '../api/types';
import type { RootStackParamList } from '../navigation/types';
import { mailSplitFit, paneFitToRemember, returnsToPane } from '../navigation/open-message';
import { setPendingMailMessage } from '../navigation/pending-mail-message';
import { MODAL_ORIENTATIONS } from '../lib/modal-orientations';
import { useSheetInsets } from '../lib/use-layout';
import { useSheetBottomInset } from '../lib/sheet-bottom-inset';
import { Watermark } from '../components/Watermark';
import { createPaneSwipeGuard } from '../lib/body-swipe';

const TOOLBAR_ACTION_MIN = 48;

type Props = NativeStackScreenProps<RootStackParamList, 'EmailThread'> & {
  /** Shown in a split view's detail pane: no back button. */
  embedded?: boolean;
  /** The pager moved to another message (the list highlights it). */
  onActiveChange?: (emailId: string, threadId?: string) => void;
  onLeaveToList?: () => void;
  onMarkedUnread?: (emailId: string) => (() => void) | undefined;
  onRemovedMessages?: (emailIds: string[]) => void;
};

// How much of the card above the opened one stays in view when a long
// conversation opens scrolled to it.
const OPENED_CARD_PEEK = 56;
/** How long after opening the viewer may still scroll to the open card. */
const REVEAL_WINDOW_MS = 2000;

// How long the pages beside the one on screen wait for its body at most.
const NEIGHBOUR_FALLBACK_MS = 1500;

// How long a widget's Reply waits for the saved reply to be read at most.
const REPLY_DRAFT_WAIT_MS = 500;

// Actions finish after the viewer may already have gone back, so a failure is
// reported as a toast instead of vanishing with the promise (webmail
// `lib/email-action-toast.ts`).
function toastFailure(title: string, err: unknown): void {
  console.warn('[viewer]', title, err);
  toast.error(title, err instanceof Error ? err.message : undefined);
}

/**
 * The viewer route. A new target handed to it while it is showing (a
 * notification tapped with the viewer open) arrives as new params on the same
 * route; the viewer is mounted afresh for it, taking its own page snapshot,
 * instead of ignoring it.
 */
export default function EmailThreadScreen(props: Props) {
  const instance = React.useRef<ViewerInstance | null>(null);
  instance.current = viewerInstance(instance.current, props.route.params);
  const transitionEnded = useTransitionEnded(props.navigation, !props.embedded);
  return <EmailViewer key={instance.current.key} {...props} transitionEnded={transitionEnded} />;
}

function EmailViewer({
  route, navigation, embedded = false, onActiveChange, onLeaveToList, onMarkedUnread, onRemovedMessages, transitionEnded,
}: Props & { transitionEnded: boolean }) {
  const besideControls = useHeaderBesideWindowControls();
  const headerLeading = useHeaderLeading();
  const c = useColors();
  const scaledType = useTypography();
  const styles = React.useMemo(() => makeStyles(c, scaledType), [c, scaledType]);
  const { t } = useLocaleStore();
  // The JMAP account the message lives in, as the screen that opened it named
  // it (undefined = the user's own). Never the open folder's: that may be
  // another account holding a different message under the same id (B3).
  // Fixed for this instance: a new target mounts a new one.
  const [ownerAccountId] = React.useState(route.params.jmapAccountId);
  // The displayed email is tracked in local state (not a route param) so that
  // swiping / Prev-Next can switch messages in place without remounting the
  // screen — which is what produced the loading flash on every change.
  const [activeEmailId, setActiveEmailId] = React.useState(route.params.emailId);
  const onActiveChangeRef = React.useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  // Pages are as wide as the pager itself, which is the window on a phone
  // but only the detail pane in a split view. Measured, so a rotation or a
  // pane resize re-sizes them. The pages render only once it is measured:
  // laid out at the window's width first, a split view's pager scrolled the
  // opened message to the wrong offset, and on a tablet the pane once stayed
  // empty (just the toolbar and the bottom bar) until the message was
  // reopened.
  // A phone's pager is as wide as the window's safe area, so its first render has the page.
  const wideWindow = useLayout().isSplit;
  const [measuredWidth, setMeasuredWidth] = React.useState(
    embedded || wideWindow ? 0 : windowWidth - insets.left - insets.right,
  );
  const pageWidth = measuredWidth || windowWidth;
  const markRead = useEmailStore((s) => s.markRead);
  const setKeywordForEmails = useEmailStore((s) => s.setKeywordForEmails);
  const deleteEmail = useEmailStore((s) => s.deleteEmail);
  const moveToMailbox = useEmailStore((s) => s.moveToMailbox);
  const archiveEmailAction = useEmailStore((s) => s.archiveEmail);
  const markSpam = useEmailStore((s) => s.markSpam);
  const unmarkSpam = useEmailStore((s) => s.unmarkSpam);
  const mailboxes = useEmailStore((s) => s.mailboxes);
  const currentMailboxId = useEmailStore((s) => s.currentMailboxId);
  const disableThreading = useSettingsStore((s) => s.disableThreading);
  const identities = useSettingsStore((s) => s.identities);
  const ensureIdentities = useSettingsStore((s) => s.ensureIdentities);
  const deleteAction = useSettingsStore((s) => s.deleteAction);
  const permanentlyDeleteJunk = useSettingsStore((s) => s.permanentlyDeleteJunk);
  const postExportAction = useSettingsStore((s) => s.postExportAction);
  const emailAlwaysLightMode = useSettingsStore((s) => s.emailAlwaysLightMode);
  const exportSpaceReplacement = useSettingsStore((s) => s.exportSpaceReplacement);
  const exportLowercase = useSettingsStore((s) => s.exportLowercase);
  const exportStripDiacritics = useSettingsStore((s) => s.exportStripDiacritics);
  const resolvedTheme = useResolvedTheme();
  // Held for the account after the first read, even when it has none.
  React.useEffect(() => { void ensureIdentities(); }, [ensureIdentities]);

  // The account whose mail the store's list holds (the open folder's, or a
  // filtered one's). Its rows only stand for this message when that is the
  // message's account.
  const listAccountId = useEmailStore((s) => listedAccountId(s));

  // The pages the pager swipes through (see viewerPages), taken once when the
  // viewer opens: new mail or a refresh must not shift the page under the
  // user while the toolbar acts on `activeEmailId` (B5).
  // A page handed over by id takes the row its list left in the cache (the
  // Unified Inbox's, a tapped one), so its header can be painted too.
  const [emails, setEmails] = React.useState<Email[]>(() => viewerPages({
    emailId: route.params.emailId,
    threadId: route.params.threadId,
    emailIds: route.params.emailIds,
    // Only the list rows of the message's account: none when the open
    // folder is another's, that account's rows of an "All folders" list or
    // a tag view, whose ids repeat across accounts (#1082).
    list: listRowsOfAccount(ownerAccountId),
    threading: !disableThreading,
  }).map((page) => (page.receivedAt ? page : peekRow(page.id, ownerAccountId) ?? page)));
  const emailsRef = React.useRef(emails);
  emailsRef.current = emails;

  const currentMailboxRole = React.useMemo(
    () => (currentMailboxId ? mailboxes.find((m) => m.id === currentMailboxId)?.role ?? null : null),
    [mailboxes, currentMailboxId],
  );

  const currentIndex = emails.findIndex((e) => e.id === activeEmailId);
  const prevEmail = currentIndex > 0 ? emails[currentIndex - 1] : null;
  const nextEmail = currentIndex >= 0 && currentIndex < emails.length - 1 ? emails[currentIndex + 1] : null;
  const paged = emails.length > 1;
  const prevId = prevEmail?.id;
  const nextId = nextEmail?.id;

  const readingPane = useSettingsStore((s) => s.readingPane);
  const paneFit = mailSplitFit(windowWidth, windowHeight, useMeasuredMailContentWidth(windowWidth, layoutFor(windowWidth, windowHeight).isSplit));
  const lastPaneFit = React.useRef(paneFit);
  const focused = useIsFocused();
  const openedAccount = React.useRef(useAuthStore.getState().activeAccountId);
  React.useEffect(() => {
    const before = lastPaneFit.current;
    lastPaneFit.current = paneFitToRemember({ last: before, now: paneFit, focused });
    if (embedded) return;
    const stack = navigation.getState().routes.map((r) => r.name);
    const sameAccount = useAuthStore.getState().activeAccountId === openedAccount.current;
    if (!returnsToPane({ fromPane: route.params.fromPane === true, before, now: paneFit, readingPane, stack, focused, sameAccount })) return;
    const page = emails.find((e) => e.id === activeEmailId);
    setPendingMailMessage(
      {
        ...route.params,
        emailId: activeEmailId,
        threadId: page?.threadId ?? route.params.threadId,
        subject: activeEmailId === route.params.emailId ? route.params.subject : undefined,
        fromPane: undefined,
        action: replyActionToHandBack({ action: route.params.action, opened: reply.opened.current, samePage: activeEmailId === route.params.emailId }),
      },
      openedAccount.current,
    );
    reply.handBack();
    navigation.goBack();
  }, [paneFit, focused, embedded, navigation, route.params, readingPane, emails, activeEmailId]);

  const [error, setError] = React.useState<{ message: string; canRetry: boolean } | null>(null);
  const [retryNonce, setRetryNonce] = React.useState(0);
  const [moreMenuOpen, setMoreMenuOpen] = React.useState(false);
  const [moveMenuOpen, setMoveMenuOpen] = React.useState(false);
  const [moveTargetMode, setMoveTargetMode] = React.useState<'message' | 'conversation'>('message');
  const [tagMenuOpen, setTagMenuOpen] = React.useState(false);
  // Tag changes made in the sheet get one Undo, shown once it closes.
  const tagUndoGroup = useTagUndoGroup(tagMenuOpen);
  const [rulesOpen, setRulesOpen] = React.useState(false);
  const [addressSheet, setAddressSheet] = React.useState<EmailAddress | null>(null);
  // Per-message override of the light/dark rendering (More sheet toggle).
  const [themeOverrides, setThemeOverrides] = React.useState<Record<string, 'light' | 'dark'>>({});
  // Per-message "Show as plain text" (More sheet); unset follows "Plain Text Only".
  const [plainOverrides, setPlainOverrides] = React.useState<Record<string, boolean>>({});
  const plainTextMode = useSettingsStore((s) => s.plainTextMode);
  const showFormatted = React.useCallback(
    (m: Email) => setPlainOverrides((prev) => ({ ...prev, [m.id]: false })),
    [],
  );

  // Message details and conversations come from the shared cache
  // (lib/email-detail-cache): every rendered pane, the active one and its
  // neighbours, reads from it, so a swipe lands on ready content and a message
  // opened before paints at once. `cacheVersion` is bumped on every change to
  // it so the panes re-render.
  const [cacheVersion, setCacheVersion] = React.useState(0);
  const bumpCache = React.useCallback(() => setCacheVersion((v) => v + 1), []);
  React.useEffect(() => subscribeEmailCache(bumpCache), [bumpCache]);
  const detailOf = React.useCallback(
    (id: string) => peekDetail(id, ownerAccountId),
    [ownerAccountId],
  );
  const [initial] = React.useState(() => ({
    hasBody: !!peekDetail(route.params.emailId, ownerAccountId),
    hasThread: !!route.params.threadId && !!peekThread(route.params.threadId, ownerAccountId),
  }));
  const showBody = transitionEnded || initial.hasBody;
  const showThread = transitionEnded || initial.hasThread;
  const email = React.useMemo(
    () => detailOf(activeEmailId) ?? null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeEmailId, cacheVersion, detailOf],
  );
  const prepareBody = usePrepareBody();
  React.useEffect(() => {
    if (email && !showBody) prepareBody(email, ownerAccountId);
  }, [email, showBody, prepareBody, ownerAccountId]);
  const activeThreadId = email?.threadId ?? emails[currentIndex]?.threadId;
  React.useEffect(() => { onActiveChangeRef.current?.(activeEmailId, activeThreadId); }, [activeEmailId, activeThreadId]);
  // Conversations whose fetch failed with nothing held: shown as one message.
  const failedThreads = React.useRef(new Set<string>()).current;

  // --- Pager -------------------------------------------------------------
  // A 3-page windowed horizontal ScrollView in explicit LTR layout coordinates
  // so total width stays <= 3 viewports and RN VirtualizedList RTL offset math
  // is never invoked (#243).
  const pagerRef = React.useRef<ScrollView>(null);
  const isRtl = I18nManager.isRTL;
  const activeLogicalIndex = Math.max(0, emails.findIndex((e) => e.id === activeEmailId));
  const windowState = React.useMemo(
    () => pagerWindow(emails, activeLogicalIndex, isRtl),
    [emails, activeLogicalIndex, isRtl],
  );

  // What each page's list row said about its message the first time it is
  // loaded here: a copy held from an earlier open that disagrees with it (the
  // user marked it unread in the list a moment ago) is checked first. Later
  // loads go by the cache, which has the viewer's own changes.
  const hintedIds = React.useRef(new Set<string>()).current;
  const hintFor = React.useCallback((id: string): FlagsHint | undefined => {
    if (hintedIds.has(id)) return undefined;
    hintedIds.add(id);
    const row = emails.find((e) => e.id === id);
    return row?.keywords ? { keywords: row.keywords, mailboxIds: row.mailboxIds } : undefined;
  }, [emails, hintedIds]);

  // Cache first: a held copy renders at once and the promise resolves with the
  // checked one (which mark-as-read goes by). Concurrent loads share a request.
  // `onGone` hears when the server has no such message any more.
  const ensureDetail = React.useCallback(
    (id: string, onGone?: () => void, onError?: (err: unknown) => void): Promise<Email | null> =>
      loadDetail(id, ownerAccountId, hintFor(id)).catch((err) => {
        if (err instanceof EmailNotFoundError) onGone?.();
        else onError?.(err);
        return peekDetail(id, ownerAccountId) ?? null;
      }),
    [ownerAccountId, hintFor],
  );
  const ensureDetails = React.useCallback((ids: string[]) => {
    const missing = ids.filter((id) => !peekDetail(id, ownerAccountId));
    if (missing.length > 0) void loadDetails(missing, ownerAccountId);
  }, [ownerAccountId]);

  // The conversation's members without bodies; the cards fetch bodies only
  // when opened (ensureDetails). The neighbouring pages ask in the same tick
  // once they are let go, which the cache sends as one Thread/get.
  // Settles once the conversation was checked against the server (or that
  // failed): what its pages decide from its members' read state waits for it.
  const ensureThread = React.useCallback((threadId: string): Promise<void> => (
    loadThread(threadId, ownerAccountId).then(() => undefined, (err) => {
      console.warn('[thread] fetch failed', err);
      // Show the single message instead of a spinner that never ends.
      failedThreads.add(threadId);
      bumpCache();
    })
  ), [ownerAccountId, failedThreads, bumpCache]);
  const threadIdsOf = React.useCallback((threadId: string): string[] | null => {
    const view = peekThread(threadId, ownerAccountId);
    if (view) return view.ids;
    return failedThreads.has(threadId) ? [] : null;
  }, [ownerAccountId, failedThreads]);
  // The conversation's size as the store's list knows it, for pages that are
  // that list's rows (its counts are keyed by the row's account and thread).
  const [storeRows] = React.useState(() => new Set(useEmailStore.getState().emails));
  const threadSizeOf = React.useCallback(
    (page: Email): number | undefined => (storeRows.has(page) && page.threadId
      ? useEmailStore.getState().threadCounts[accountScopedId(page, page.threadId)]
      : undefined),
    [storeRows],
  );
  const memberOf = React.useCallback(
    (threadId: string, id: string): Email | undefined =>
      peekDetail(id, ownerAccountId) ?? peekThread(threadId, ownerAccountId)?.headers.get(id),
    [ownerAccountId],
  );

  // The pages beside the one on screen wait for it: their fetches and
  // WebViews would otherwise compete with it for the network, the JS thread
  // and the WebView process while it opens. They are let go once its body has
  // reported its height, as soon as the user starts to swipe, or after a
  // while regardless, and never while the screen slides in; until then they are empty.
  const [neighboursReady, setNeighboursReady] = React.useState(false);
  const releaseNeighbours = React.useCallback(() => setNeighboursReady(true), []);
  const showNeighbours = neighboursReady && transitionEnded;
  React.useEffect(() => {
    if (neighboursReady) return;
    const timer = setTimeout(releaseNeighbours, NEIGHBOUR_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [neighboursReady, releaseNeighbours]);

  // Both neighbours in one request once they may load (see neighboursReady).
  React.useEffect(() => {
    if (!showNeighbours) return;
    const ids = [prevId, nextId].filter((id): id is string => !!id && !peekDetail(id, ownerAccountId));
    if (ids.length === 0) return;
    void loadDetails(ids, ownerAccountId, Object.fromEntries(ids.map((id) => [id, hintFor(id)])));
  }, [showNeighbours, prevId, nextId, ownerAccountId, hintFor]);

  const goToIndex = React.useCallback((index: number) => {
    if (index < 0 || index >= emails.length) return;
    releaseNeighbours();
    const target = emails[index];
    if (target) setActiveEmailId(target.id);
  }, [emails, releaseNeighbours]);

  const settleUntil = React.useRef(0);
  const onDragBegin = React.useCallback(() => {
    settleUntil.current = 0;
    releaseNeighbours();
  }, [releaseNeighbours]);
  const onMomentumEnd = React.useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const settling = Date.now() < settleUntil.current;
    const slot = pageAfterScroll({ settling, offset: e.nativeEvent.contentOffset.x, pageWidth, count: windowState.pages.length });
    if (slot === null) {
      if (Math.abs(e.nativeEvent.contentOffset.x - windowState.activeSlot * pageWidth) > 1) {
        pagerRef.current?.scrollTo({ x: windowState.activeSlot * pageWidth, y: 0, animated: false });
      }
      return;
    }
    const target = windowState.pages[slot];
    if (target && target.id !== activeEmailId) {
      // Android reports the end of one swipe twice; the second would turn another page.
      settleUntil.current = Date.now() + PAGER_SETTLE_MS;
      setActiveEmailId(target.id);
    }
  }, [windowState, pageWidth, activeEmailId]);

  const snapToActive = React.useCallback(() => {
    pagerRef.current?.scrollTo({ x: windowState.activeSlot * pageWidth, y: 0, animated: false });
  }, [windowState.activeSlot, pageWidth]);
  React.useLayoutEffect(() => {
    settleUntil.current = Date.now() + PAGER_SETTLE_MS;
    snapToActive();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageWidth, emails]);
  React.useLayoutEffect(() => {
    snapToActive();
  }, [activeEmailId, snapToActive]);
  const onPagerLayout = React.useCallback((e: LayoutChangeEvent) => {
    const width = e.nativeEvent.layout.width;
    if (width > 0) setMeasuredWidth((prev) => (Math.abs(prev - width) < 0.01 ? prev : width));
  }, []);

  // While the body is pinch-zoomed the pager must not treat horizontal
  // gestures as page swipes.
  const [pagerLocked, setPagerLocked] = React.useState(false);
  React.useEffect(() => { setPagerLocked(false); }, [activeEmailId]);

  const markAsReadDelay = useSettingsStore((s) => s.markAsReadDelay);
  const bottomQuickActionsRaw = useSettingsStore((s) => s.bottomQuickActions);
  // The organisation's Archive gate (webmail lib/archive-gate.ts): off, a
  // stored Archive quick action gives way and no Archive button shows.
  const archiveEnabled = usePolicyFeature('archiveActionEnabled');
  const bottomActions = React.useMemo(
    () => bottomQuickActionsFor(bottomQuickActionsRaw, archiveEnabled),
    [bottomQuickActionsRaw, archiveEnabled],
  );
  // Any reply-family action the user pulled out of the bottom bar is surfaced
  // in the top toolbar so it stays reachable.
  const relocatedActions = React.useMemo(
    () => REPLY_QUICK_ACTIONS.filter((a) => !bottomActions.includes(a)),
    [bottomActions],
  );

  // A group account's messages are tagged with its shared tags (#1310).
  const keywordDefs = useAccountKeywordDefs(ownerAccountId);
  const hydrateKeywords = useKeywordsStore((s) => s.hydrate);
  const keywordsHydrated = useKeywordsStore((s) => s.hydrated);
  React.useEffect(() => { if (!keywordsHydrated) void hydrateKeywords(); }, [keywordsHydrated, hydrateKeywords]);

  // Optimistically write a message's keywords into the cache (the single source
  // of truth for every pane, and for the next open); its listeners re-render.
  const updateLocalKeywords = React.useCallback((id: string, next: Record<string, boolean>) => {
    patchDetail(id, ownerAccountId, { keywords: next });
  }, [ownerAccountId]);

  // Mark read through the store (its list row and offline queue) only when
  // the list holds the message's account, or its row in an "All folders"
  // list or a tag view (#1082); the store would otherwise read the id as a
  // row of the open folder's account (B3), so go to the server.
  const markSeen = React.useCallback(
    (id: string) => (listAccountId === ownerAccountId || listRowsOfAccount(ownerAccountId).some((e) => e.id === id)
      ? markRead(id, ownerAccountId)
      : patchKeywordsForEmails([id], { $seen: true }, ownerAccountId)),
    [listAccountId, ownerAccountId, markRead],
  );

  // Star, tag and unread go through the store as well, which knows the
  // message's account from `viewed`: offline they wait in the outbox, and the
  // list row follows when the list holds that account (never a same-id row
  // of another one).
  const setKeyword = React.useCallback(
    (target: Email, token: string, on: boolean, undoGroup?: string) =>
      setKeywordForEmails([target.id], token, on, { email: target, accountId: ownerAccountId }, { undoGroup }),
    [setKeywordForEmails, ownerAccountId],
  );

  // Mark a message read per the user's delay setting: -1 never, 0 instantly,
  // >0 after that many milliseconds. Returns a cancel function.
  const scheduleMarkRead = React.useCallback((target: Email): (() => void) => {
    if (target.keywords?.$seen || markAsReadDelay === -1) return () => undefined;
    // Another account opened during the delay: its ids name other messages.
    const account = useEmailStore.getState().activeAccountId;
    const apply = () => {
      if (useEmailStore.getState().activeAccountId !== account) return;
      // The keywords as they are now: a star or tag set during the delay stays.
      const current = peekDetail(target.id, ownerAccountId) ?? target;
      updateLocalKeywords(target.id, { ...current.keywords, $seen: true });
      markSeen(target.id).catch((err) => {
        // Refused (a shared folder without the right to set it; Stalwart 1.0
        // with 100 keywords on the message): it stays unread.
        console.warn('[viewer] mark as read failed', err);
        const { $seen: _seen, ...rest } = (peekDetail(target.id, ownerAccountId) ?? current).keywords ?? {};
        updateLocalKeywords(target.id, rest);
      });
    };
    if (markAsReadDelay > 0) {
      const timer = setTimeout(apply, markAsReadDelay);
      return () => clearTimeout(timer);
    }
    apply();
    return () => undefined;
  }, [markAsReadDelay, markSeen, updateLocalKeywords, ownerAccountId]);

  React.useEffect(() => {
    let cancelled = false;
    let cancelRead: (() => void) | null = null;
    // Refresh the active message — a cached copy renders immediately while
    // this lands. Then mark it read per the user's delay.
    setError(null);
    void (async () => {
      let gone = false;
      let loadError: unknown = null;
      const fetched = await ensureDetail(activeEmailId, () => { gone = true; }, (err) => { loadError = err; });
      if (cancelled) return;
      if (!fetched) {
        if (!detailOf(activeEmailId)) {
          // Deleted or moved elsewhere, offline with no cached body, or transport error.
          setError(viewerLoadFailure({ gone, online: useNetworkStore.getState().online, error: loadError }, t));
          if (gone) void useEmailStore.getState().refreshEmails();
        }
        return;
      }
      cancelRead = scheduleMarkRead(fetched);
    })();
    return () => {
      cancelled = true;
      cancelRead?.();
    };
  }, [activeEmailId, ensureDetail, scheduleMarkRead, detailOf, t, retryNonce]);

  const starred = !!email?.keywords?.$flagged;
  const unread = !!email && !email.keywords?.$seen;

  // Move/archive/spam/trash targets have to live in the message's own account,
  // whatever folder is open (B3). None are found while that account's folders
  // are unknown, and the actions then refuse rather than guess.
  const scopedMailboxes = React.useMemo(
    () => mailboxesOfAccount(mailboxes, ownerAccountId),
    [mailboxes, ownerAccountId],
  );
  // The store's rule (role, else a folder named exactly "Archive"), so the
  // button is offered exactly when the archive action can file the message.
  const archiveMailbox = React.useMemo(
    () => findArchiveMailbox(scopedMailboxes),
    [scopedMailboxes],
  );
  const junkMailbox = React.useMemo(
    () => scopedMailboxes.find((m) => m.role === 'junk' || m.role === 'spam'),
    [scopedMailboxes],
  );
  const inboxMailbox = React.useMemo(
    () => scopedMailboxes.find((m) => m.role === 'inbox'),
    [scopedMailboxes],
  );
  // `mailboxIds` comes back from the server unprefixed, so compare on the
  // folder's raw id rather than the sidebar key.
  const isInJunk = !!(junkMailbox && email?.mailboxIds?.[junkMailbox.originalId ?? junkMailbox.id]);
  const trashMailbox = React.useMemo(() => findTrashMailbox(scopedMailboxes), [scopedMailboxes]);
  // The folder the message is filed in (the one it was opened from, when
  // that is one of its own): what delete and move take it out of.
  const sourceMailbox = React.useMemo(
    () => mailboxOfEmail(scopedMailboxes, email?.mailboxIds, currentMailboxId),
    [scopedMailboxes, email, currentMailboxId],
  );
  const isInTrash = !!(trashMailbox && sourceMailbox?.id === trashMailbox.id);
  // Restore: back where this device saw it come from, else Drafts, Sent or
  // the Inbox by what it is (webmail e8d8486b8, 10d6bb0c2).
  React.useEffect(() => { void loadTrashOrigins(); }, []);
  const listLogin = useEmailStore((s) => s.activeAccountId);
  const restoreTo = isInTrash && email && trashMailbox
    ? restoreTarget(email, trashMailbox.id, scopedMailboxes, identities.map((i) => i.email), listLogin)
    : undefined;
  // Without an Archive folder the store makes one (webmail #1176).
  const canArchive = archiveEnabled && (!archiveMailbox || sourceMailbox?.id !== archiveMailbox.id);
  // Not spam files back into the Inbox, so it needs one.
  const canToggleSpam = isInJunk ? !!inboxMailbox : !!junkMailbox;
  // Report phishing, when the organisation set a report address (webmail
  // 50f95f446): not for the user's own mail or a message reported already.
  const policy = usePolicyStore((s) => s.effective);
  const phishingSetup = React.useMemo(() => phishingReportSetup(policy), [policy]);
  const canReportPhishing = !!phishingSetup && !!email && isReportable(
    email,
    sourceMailbox?.role,
    scopedMailboxes.filter((m) => email.mailboxIds?.[m.originalId ?? m.id]).map((m) => m.role),
  );

  const onToggleKeyword = (token: string) => {
    if (!email) return;
    const next = { ...email.keywords };
    if (next[token]) delete next[token];
    else next[token] = true;
    updateLocalKeywords(email.id, next);
    setKeyword(email, token, !!next[token], tagUndoGroup || undefined).catch((err) => {
      updateLocalKeywords(email.id, email.keywords);
      toastFailure(t('notifications.tag_failed', 'Tagging failed'), err);
    });
  };

  // Toggle the star on a specific message — used both by the toolbar (current
  // message) and by each pane's own subject star / card header.
  const toggleStarFor = React.useCallback((target: Email) => {
    const next = { ...target.keywords };
    if (next.$flagged) delete next.$flagged;
    else next.$flagged = true;
    updateLocalKeywords(target.id, next);
    setKeyword(target, '$flagged', !!next.$flagged).catch((err) => {
      updateLocalKeywords(target.id, target.keywords);
      toastFailure(t('notifications.error_updating', 'Failed to update email'), err);
    });
  }, [updateLocalKeywords, setKeyword, t]);

  const onToggleStar = () => { if (email) toggleStarFor(email); };

  const onToggleUnread = () => {
    if (!email) return;
    const failed = (err: unknown) => {
      updateLocalKeywords(email.id, email.keywords);
      toastFailure(t('notifications.error_updating', 'Failed to update email'), err);
    };
    if (unread) {
      markSeen(email.id).catch(failed);
      updateLocalKeywords(email.id, { ...email.keywords, $seen: true });
    } else {
      const next = { ...email.keywords };
      delete next.$seen;
      updateLocalKeywords(email.id, next);
      const undoUnread = onMarkedUnread?.(email.id);
      setKeyword(email, '$seen', false).catch((err) => {
        undoUnread?.();
        failed(err);
      });
      const nextPage = returnToListAfterAction(embedded) ? null : pageAfterRemoval(emailsRef.current, email.id);
      if (nextPage) goToIndex(emailsRef.current.indexOf(nextPage));
      else if (embedded) onLeaveToList?.();
      else navigation.goBack();
    }
  };

  // Banners and the quick reply hand back the message with a keyword changed
  // (`$mdnsent`, `$answered`); only that goes into the cache.
  const onEmailPatched = React.useCallback((patched: Email) => {
    patchDetail(patched.id, ownerAccountId, { keywords: patched.keywords });
  }, [ownerAccountId]);

  const leaveRemoved = (removedId: string, alsoRemoved: readonly string[] = []) => {
    if (embedded) {
      if (onRemovedMessages) onRemovedMessages([removedId, ...alsoRemoved.filter((id) => id !== removedId)]);
      else navigation.goBack();
      return;
    }
    if (returnToListAfterAction(false)) {
      navigation.goBack();
      return;
    }
    const next = pageAfterRemoval(emailsRef.current, removedId, alsoRemoved);
    if (!next) {
      navigation.goBack();
      return;
    }
    const gone = new Set([removedId, ...alsoRemoved]);
    setEmails((pages) => pages.filter((page) => !gone.has(page.id)));
    setActiveEmailId(next.id);
  };

  // `login`: the one the delete was asked for in; a switch of accounts leaves
  // the question open.
  const performDelete = (login: SignedInLogin) => {
    if (!email || !sourceMailbox || !trashMailbox) return;
    const work = async () => {
      assertSignedIn(login);
      await deleteEmail(email.id, trashMailbox.id, sourceMailbox.id, { email, accountId: ownerAccountId });
    };
    work()
      .catch((err) => toastFailure(t('notifications.error_deleting', 'Failed to delete email'), err));
    leaveRemoved(email.id);
  };

  const onDelete = () => {
    if (!email) return;
    if (!trashMailbox || !sourceMailbox) {
      Alert.alert(
        t('email_list.error', 'Error'),
        t('email_list.no_trash_folder', 'Could not find a Trash folder on the server. Please check your mailbox configuration.'),
      );
      return;
    }
    const login = signedInLogin();
    // The store destroys (instead of moving) in trash, for junk when the user
    // opted to skip the trash, and when the delete action is "permanent" -
    // none of those can be undone, so confirm first.
    const permanent = destroysOnDelete(email, deletePolicyFor(scopedMailboxes, {
      viewedMailboxId: sourceMailbox.originalId ?? sourceMailbox.id,
      deleteAction,
      permanentlyDeleteJunk,
    }));
    if (permanent) {
      Alert.alert(
        t('email_viewer.delete_permanently_title', 'Delete permanently?'),
        t('email_viewer.delete_permanently_message', 'This message will be deleted permanently and cannot be recovered.'),
        [
          { text: t('common.cancel', 'Cancel'), style: 'cancel' },
          { text: t('common.delete', 'Delete'), style: 'destructive', onPress: () => performDelete(login) },
        ],
      );
      return;
    }
    // "Confirm before deleting" (webmail lib/mail-removal-confirm.ts).
    void confirmMailRemoval('delete', 1, t).then((ok) => { if (ok) performDelete(login); });
  };

  const onArchive = () => {
    if (!email || !canArchive) return;
    // A switch of accounts leaves the question open.
    const login = signedInLogin();
    void confirmMailRemoval('archive', 1, t).then((ok) => {
      if (!ok) return;
      const work = async () => {
        assertSignedIn(login);
        await archiveEmailAction(email.id, { email, accountId: ownerAccountId });
      };
      work()
        .catch((err) => toastFailure(t('notifications.error_archiving', 'Failed to archive email'), err));
      leaveRemoved(email.id);
    });
  };

  // Report spam in the reader toolbar of an open conversation moves the whole
  // conversation (#2178); drafts and Sent copies stay out outside Drafts/Sent.
  const activeThreadIds = React.useMemo(
    () => (!disableThreading && activeThreadId ? (threadIdsOf(activeThreadId) ?? []) : []),
    [disableThreading, activeThreadId, threadIdsOf, cacheVersion],
  );
  const hasConversation = activeThreadIds.length > 1;
  const conversationWhere = React.useCallback(() => {
    const sentIds = new Set(scopedMailboxes.filter((m) => m.role === 'sent').map((m) => m.originalId ?? m.id));
    const draftIds = new Set(scopedMailboxes.filter((m) => m.role === 'drafts').map((m) => m.originalId ?? m.id));
    const junkIds = new Set(scopedMailboxes.filter((m) => m.role === 'junk' || m.role === 'spam').map((m) => m.originalId ?? m.id));
    // The list's folder counts only when the message is filed in it: opened
    // from a notification, the Unified Inbox or a search, it can be anywhere.
    const { searchQuery, filters } = useEmailStore.getState();
    const shownFolder = listFolder(effectiveFolderScope(searchQuery, filters, currentMailboxRole), currentMailboxId, mailboxes);
    return {
      folderRole: shownFolder && shownFolder.id === sourceMailbox?.id ? shownFolder.role : null,
      inSent: (e: Email) => Object.keys(e.mailboxIds ?? {}).some((id) => e.mailboxIds[id] && sentIds.has(id)),
      inDrafts: (e: Email) => Object.keys(e.mailboxIds ?? {}).some((id) => e.mailboxIds[id] && draftIds.has(id)),
      inJunk: (e: Email) => Object.keys(e.mailboxIds ?? {}).some((id) => e.mailboxIds[id] && junkIds.has(id)),
    };
  }, [scopedMailboxes, mailboxes, currentMailboxId, currentMailboxRole, sourceMailbox]);
  const conversationMembers = React.useCallback((): Email[] => {
    if (!activeThreadId) return email ? [email] : [];
    const members: Email[] = [];
    for (const id of activeThreadIds) {
      const m = memberOf(activeThreadId, id);
      if (m) members.push(m);
    }
    if (members.length === 0 && email) return [email];
    return members;
  }, [activeThreadId, activeThreadIds, memberOf, email]);
  const sayNothingTaken = React.useCallback((action: 'spam' | 'notSpam' | 'archive' | 'delete' | 'move', members: Email[]) => {
    const where = conversationWhere();
    const onlyDrafts = members.length > 0 && members.every((e) => e.keywords?.$draft === true || where.inDrafts(e));
    if (onlyDrafts) {
      toast.info(t('notifications.row_only_drafts', '{count, plural, one {Not changed: this is a draft. Open Drafts to change it.} other {Not changed: these are drafts. Open Drafts to change them.}}', { count: members.length }));
    } else if (action === 'spam') {
      toast.info(t('notifications.spam_own_copies', '{count, plural, one {Not reported as spam: you sent this message.} other {Not reported as spam: you sent these messages.}}', { count: members.length }));
    } else if (action === 'archive') {
      toast.info(t('notifications.archive_own_copies', '{count, plural, one {Not archived: you sent this message, so it stays in Sent.} other {Not archived: you sent these messages, so they stay in Sent.}}', { count: members.length }));
    } else if (action === 'notSpam') {
      toast.info(t('notifications.none_in_spam', 'Not changed: none of these messages is in Spam.'));
    }
  }, [conversationWhere, t]);
  const refreshAfterConversationAction = () => {
    const store = useEmailStore.getState();
    void store.refreshEmails();
    void store.fetchMailboxes();
  };

  // The same store path as the list and swipe actions: files into the
  // message's own Junk or Inbox, flips `$junk`/`$notjunk` and honours
  // trash-and-read (#695). In an open conversation it acts on every eligible
  // message (#2178).
  const onToggleSpam = () => {
    if (!email || !canToggleSpam) return;
    setMoreMenuOpen(false);
    if (hasConversation) {
      const members = conversationMembers();
      const action = isInJunk ? 'notSpam' : 'spam';
      const targets = rowMessages(members, action, conversationWhere());
      if (targets.length === 0) {
        sayNothingTaken(action, members);
        return;
      }
      const ids = targets.map((m) => m.id);
      const dest = isInJunk ? inboxMailbox : junkMailbox;
      if (!dest) return;
      const destId = dest.originalId ?? dest.id;
      const work = isInJunk
        ? apiUndoSpam(ids, destId, ownerAccountId)
        : apiMarkAsSpam(ids, destId, ownerAccountId, { markRead: deleteAction === 'trash-and-read' });
      work
        .then(refreshAfterConversationAction)
        .catch((err) => toastFailure(
          isInJunk
            ? t('email_viewer.spam.error_not_spam', 'Failed to restore email')
            : t('email_viewer.spam.error', 'Failed to report spam'),
          err,
        ));
      leaveRemoved(email.id, ids);
      return;
    }
    const viewed = { email, accountId: ownerAccountId };
    if (isInJunk) {
      unmarkSpam([email.id], viewed)
        .catch((err) => toastFailure(t('email_viewer.spam.error_not_spam', 'Failed to restore email'), err));
    } else {
      markSpam([email.id], viewed)
        .catch((err) => toastFailure(t('email_viewer.spam.error', 'Failed to report spam'), err));
    }
    leaveRemoved(email.id);
  };

  const onReportPhishing = () => {
    if (!email || !phishingSetup || !canReportPhishing) return;
    setMoreMenuOpen(false);
    const setup = phishingSetup;
    const target = email;
    Alert.alert(
      t('phishing_report.confirm_title', 'Report phishing?'),
      t(
        'phishing_report.confirm_message',
        '{count, plural, one {The message goes to {address} and moves to Junk.} other {Each of the # messages goes to {address} as its own report and moves to Junk.}}',
        { count: 1, address: setup.address },
      ),
      [
        { text: t('phishing_report.cancel', 'Cancel'), style: 'cancel' },
        {
          text: t('phishing_report.confirm', 'Report'),
          style: 'destructive',
          onPress: () => {
            reportEmailAsPhishing(target, ownerAccountId, setup, t)
              .then((result) => {
                if (result === 'notMoved') {
                  toast.error(t(
                    'phishing_report.not_moved',
                    "{count, plural, one {Reported to {address}, but the message couldn't be moved to Junk.} other {Reported to {address}, but # messages couldn't be moved to Junk.}}",
                    { count: 1, address: setup.address },
                  ));
                }
              })
              .catch((err) => toastFailure(
                t('phishing_report.failed', "{count, plural, one {The message couldn't be reported.} other {# messages couldn't be reported.}}", { count: 1 }),
                err,
              ));
            leaveRemoved(target.id);
          },
        },
      ],
    );
  };

  const onMoveToMailbox = (toId: string) => {
    if (!email || !sourceMailbox || toId === sourceMailbox.id) return;
    const isConversation = moveTargetMode === 'conversation' && hasConversation;
    setMoveMenuOpen(false);
    setMoveTargetMode('message');
    setMoreMenuOpen(false);
    if (isConversation) {
      const members = conversationMembers();
      const targets = rowMessages(members, 'move', conversationWhere());
      if (targets.length === 0) {
        sayNothingTaken('move', members);
        return;
      }
      const dest = scopedMailboxes.find((m) => m.id === toId);
      const destRawId = dest?.originalId ?? toId;
      restoreEmailMailboxes(targets.map((m) => ({ id: m.id, mailboxIds: { [destRawId]: true } })), ownerAccountId)
        .then(refreshAfterConversationAction)
        .catch((err) => toastFailure(t('notifications.move_failed', 'Move failed'), err));
      leaveRemoved(email.id, targets.map((m) => m.id));
      return;
    }
    moveToMailbox(email.id, sourceMailbox.id, toId, { email, accountId: ownerAccountId })
      .catch((err) => toastFailure(t('notifications.move_failed', 'Move failed'), err));
    leaveRemoved(email.id);
  };

  const onDeleteConversation = () => {
    if (!email || !hasConversation) return;
    setMoreMenuOpen(false);
    if (!trashMailbox || !sourceMailbox) {
      Alert.alert(
        t('email_list.error', 'Error'),
        t('email_list.no_trash_folder', 'Could not find a Trash folder on the server. Please check your mailbox configuration.'),
      );
      return;
    }
    const members = conversationMembers();
    const targets = rowMessages(members, 'delete', conversationWhere());
    if (targets.length === 0) {
      sayNothingTaken('delete', members);
      return;
    }
    const policy = deletePolicyFor(scopedMailboxes, {
      viewedMailboxId: sourceMailbox.originalId ?? sourceMailbox.id,
      deleteAction,
      permanentlyDeleteJunk,
    });
    const plan = partitionDelete(targets, policy);
    const trashRawId = trashMailbox.originalId ?? trashMailbox.id;
    // A switch of accounts leaves the question open.
    const login = signedInLogin();
    const run = async () => {
      assertSignedIn(login);
      if (plan.forever.length > 0) {
        await apiDestroyEmails(plan.forever.map((m) => m.id), ownerAccountId);
      }
      const toMove = [
        ...plan.trash.map((m) => ({ id: m.id, mailboxIds: { [trashRawId]: true } })),
        ...plan.leave.map(({ email: m, leaveMailboxId }) => {
          const next = { ...m.mailboxIds };
          delete next[leaveMailboxId];
          return { id: m.id, mailboxIds: next };
        }),
      ];
      if (toMove.length > 0) {
        assertSignedIn(login);
        await restoreEmailMailboxes(toMove, ownerAccountId);
        assertSignedIn(login);
        if (deleteAction === 'trash-and-read' && plan.trash.length > 0) {
          await patchKeywordsForEmails(plan.trash.map((m) => m.id), { $seen: true }, ownerAccountId).catch(() => undefined);
        }
      }
      refreshAfterConversationAction();
    };
    const execute = () => {
      run().catch((err) => toastFailure(t('notifications.error_deleting', 'Failed to delete email'), err));
      leaveRemoved(email.id, targets.map((m) => m.id));
    };
    if (plan.forever.length > 0) {
      Alert.alert(
        t('remove_questions.delete_conversation_forever_title', 'Delete this conversation forever?'),
        t(
          'remove_questions.delete_conversation_forever_message',
          "{count, plural, one {You can't get its message back.} other {You can't get its # messages back.}}",
          { count: plan.forever.length },
        ),
        [
          { text: t('common.cancel', 'Cancel'), style: 'cancel' },
          { text: t('common.delete', 'Delete'), style: 'destructive', onPress: execute },
        ],
      );
      return;
    }
    Alert.alert(
      t('remove_questions.delete_conversation_title', 'Delete this conversation?'),
      t('remove_questions.delete_conversation_message', 'Its messages move to the trash.'),
      [
        { text: t('common.cancel', 'Cancel'), style: 'cancel' },
        { text: t('common.delete', 'Delete'), style: 'destructive', onPress: execute },
      ],
    );
  };

  // The conversation's saved replies are read as the message opens (webmail
  // compose-p2-6), and again when its drafts change (one saved or discarded
  // meanwhile), so Reply finds them at hand instead of asking the server.
  const replyThreadId = email?.threadId;
  const replyDraftIds = replyThreadId
    ? resumableReplyDraftIds(replyThreadId, ownerAccountId, scopedMailboxes).join(',')
    : '';
  React.useEffect(() => {
    if (replyThreadId) void prepareReplyDrafts(replyThreadId, ownerAccountId, scopedMailboxes);
  }, [replyThreadId, replyDraftIds, ownerAccountId, scopedMailboxes]);

  // Reply / forward the given message (a thread card's own, or the active one).
  // A reply already saved as a draft opens again instead of a second one. Only
  // what is held counts: Reply never waits for the network, and starts a new
  // reply while the saved one is still being read.
  const navigateCompose = React.useCallback((mode: 'reply' | 'replyAll' | 'forward', target?: Email, typed?: string) => {
    const source = target ?? email;
    if (!source) return;
    if (mode !== 'forward' && source.id === route.params.emailId) reply.settle();
    if (mode !== 'forward' && !typed?.trim()) {
      const draft = heldReplyDraftContext(mode, source, ownerAccountId, scopedMailboxes);
      if (draft) {
        navigation.navigate('Compose', { draft });
        return;
      }
    }
    const params = replyComposeParams(mode, source, ownerAccountId, typed);
    if (params) navigation.navigate('Compose', params);
  }, [email, navigation, ownerAccountId, scopedMailboxes, route.params.emailId]);

  // Opened to reply (a widget's Reply): the composer follows as soon as the
  // message is here, once. If it never loads, the reader's error says why.
  // The saved reply has only just started loading then, so it gets a moment.
  const reply = useReplyAction({
    wanted: route.params.action === 'reply',
    message: email && email.id === route.params.emailId ? email : null,
    focused,
    waitMs: REPLY_DRAFT_WAIT_MS,
    start: (source) => ({
      prepared: source.threadId ? prepareReplyDrafts(source.threadId, ownerAccountId, scopedMailboxes) : Promise.resolve(),
      open: () => navigateCompose('reply', source),
    }),
  });

  // Forward the raw message as a message/rfc822 attachment (webmail 1.8.1).
  const printingAllowed = isPrintingAllowed(policy);
  const printMessage = (message: Email) => {
    const failed = () => Alert.alert(t('common.error', 'Error'), t('email_viewer.print_failed', 'Could not print this message.'));
    const body = printableBody(message.id, ownerAccountId);
    if (body === null) {
      failed();
      return;
    }
    const html = buildPrintDocument(
      body,
      message,
      formatFullDateTime(message.receivedAt, useSettingsStore.getState().timeFormat, useLocaleStore.getState().locale),
      {
        from: t('email_viewer.from', 'From'),
        to: t('email_viewer.to', 'To'),
        cc: t('email_viewer.cc', 'CC'),
        date: t('email_viewer.date', 'Date'),
        noSubject: t('email_viewer.no_subject', '(No Subject)'),
      },
    );
    // iOS shows its print sheet only once the menu is gone.
    setTimeout(() => { void printDocument(html).catch(failed); }, Platform.OS === 'ios' ? 350 : 0);
  };

  const onForwardAsAttachment = () => {
    setMoreMenuOpen(false);
    if (!email) return;
    const payload = buildForwardAsAttachmentPayload(
      email,
      t('email_composer.prefix.forward', 'Fwd:'),
      { spaceReplacement: exportSpaceReplacement, lowercase: exportLowercase, stripDiacritics: exportStripDiacritics },
    );
    if (!payload) return;
    navigation.navigate('Compose', {
      mode: 'forward',
      replyTo: {
        from: email.from?.[0] ?? { email: '' },
        subject: email.subject ?? '',
        attachments: [payload.attachment],
        originalEmailId: email.id,
        jmapAccountId: ownerAccountId,
      },
    });
  };

  // Registry of every action that can live in the bottom quick-action bar (or
  // be relocated to the top toolbar).
  const quickActionRegistry: Record<
    QuickAction,
    { label: string; icon: (size: number, color: string) => React.ReactNode; onPress: () => void; available: boolean }
  > = {
    reply: {
      label: t('email_viewer.reply', 'Reply'),
      icon: (s, col) => <Reply size={s} color={col} />,
      onPress: () => navigateCompose('reply'),
      available: true,
    },
    replyAll: {
      label: t('email_viewer.reply_all', 'Reply All'),
      icon: (s, col) => <ReplyAll size={s} color={col} />,
      onPress: () => navigateCompose('replyAll'),
      available: true,
    },
    forward: {
      label: t('email_viewer.forward', 'Forward'),
      icon: (s, col) => <Forward size={s} color={col} />,
      onPress: () => navigateCompose('forward'),
      available: true,
    },
    delete: {
      label: t('email_viewer.delete', 'Delete'),
      icon: (s, col) => <Trash2 size={s} color={col} />,
      onPress: onDelete,
      available: true,
    },
    archive: {
      label: t('email_viewer.archive', 'Archive'),
      icon: (s, col) => <Archive size={s} color={col} />,
      onPress: onArchive,
      available: canArchive,
    },
    markUnread: {
      label: unread ? t('email_viewer.read', 'Read') : t('email_viewer.unread', 'Unread'),
      icon: (s, col) => (unread ? <MailOpen size={s} color={col} /> : <Mail size={s} color={col} />),
      onPress: onToggleUnread,
      available: true,
    },
    star: {
      label: starred ? t('email_viewer.unstar', 'Unstar') : t('email_viewer.star', 'Star'),
      icon: (s, col) => (
        <Star size={s} color={starred ? c.starred : col} fill={starred ? c.starred : 'transparent'} />
      ),
      onPress: onToggleStar,
      available: true,
    },
    move: {
      label: t('email_viewer.move', 'Move'),
      icon: (s, col) => <FolderInput size={s} color={col} />,
      onPress: () => setMoveMenuOpen(true),
      available: !!sourceMailbox,
    },
    spam: {
      label: isInJunk ? t('email_viewer.not_spam_short', 'Not spam') : t('email_viewer.spam_short', 'Spam'),
      icon: (s, col) =>
        isInJunk ? <ShieldCheck size={s} color={c.success} /> : <ShieldAlert size={s} color={col} />,
      onPress: onToggleSpam,
      available: canToggleSpam,
    },
    tag: {
      label: t('email_viewer.tag', 'Tag'),
      icon: (s, col) => <Tag size={s} color={col} />,
      onPress: () => setTagMenuOpen(true),
      // Always: the tag sheet can make a new tag.
      available: true,
    },
  };

  const bottomBarHeight = 60 + Math.max(insets.bottom, 4);

  // Track the visible keyboard obstruction so quick reply stays visible and
  // the bottom bar hides while typing.
  const kbObstruction = useKeyboardObstruction(insets.bottom);

  // Drop optional toolbar buttons on narrow screens.
  const toolbarWidth = windowWidth - headerLeading;
  const toolbarFits = (optional: number) => headerLeading === 0
    || spacing.sm * 2 + (embedded ? 0 : componentSizes.buttonLg) + (relocatedActions.length + 3 + optional) * TOOLBAR_ACTION_MIN <= toolbarWidth;
  const showMarkUnread = toolbarWidth >= 340 && toolbarFits(1);
  const showArchive = toolbarWidth >= 400 && canArchive && toolbarFits(showMarkUnread ? 2 : 1);

  // The active message read as plain text, and whether it has HTML to switch from.
  const activePlainView = email ? plainOverrides[email.id] ?? plainTextMode : false;
  const activeHasHtml = !!email && !!pickEmailBody(email).html;

  // Current rendering mode of the active message, for the More sheet label.
  const activeRenderDark = email
    ? (themeOverrides[email.id] ? themeOverrides[email.id] === 'dark' : !emailAlwaysLightMode && resolvedTheme === 'dark')
    : false;

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      {/* Toolbar */}
      <View style={besideControls([styles.toolbar, embedded && styles.toolbarEmbedded])}>
        {!embedded && (
          <Pressable
            onPress={() => navigation.goBack()}
            style={styles.toolbarBack}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('common.back', 'Back')}
          >
            <ArrowLeft size={22} color={c.text} />
          </Pressable>
        )}
        <ReaderActionBar style={styles.toolbarActions}>
          {!wideWindow ? (
            <>
              {canArchive && (
                <ToolbarButton
                  icon={<Archive size={18} color={c.textSecondary} />}
                  label={t('email_viewer.archive', 'Archive')}
                  onPress={onArchive}
                />
              )}
              <ToolbarButton
                icon={<Trash2 size={18} color={c.textSecondary} />}
                label={t('email_viewer.delete', 'Delete')}
                onPress={onDelete}
              />
              {!!sourceMailbox && (
                <ToolbarButton
                  icon={<FolderInput size={18} color={c.textSecondary} />}
                  label={t('email_viewer.move', 'Move')}
                  onPress={() => setMoveMenuOpen(true)}
                />
              )}
              {canToggleSpam && (
                <ToolbarButton
                  icon={isInJunk ? <ShieldCheck size={18} color={c.success} /> : <ShieldAlert size={18} color={c.error} />}
                  label={isInJunk ? t('email_viewer.not_spam_short', 'Not spam') : t('email_viewer.spam.button_title', 'Report spam')}
                  onPress={onToggleSpam}
                />
              )}
              <ToolbarButton
                icon={
                  unread ? (
                    <MailOpen size={18} color={c.textSecondary} />
                  ) : (
                    <Mail size={18} color={c.textSecondary} />
                  )
                }
                label={unread ? t('email_viewer.read', 'Read') : t('email_viewer.unread', 'Unread')}
                onPress={onToggleUnread}
              />
              <ToolbarButton
                icon={<MoreVertical size={18} color={c.textSecondary} />}
                label={t('email_viewer.more', 'More')}
                onPress={() => setMoreMenuOpen(true)}
              />
            </>
          ) : (
            <>
              {relocatedActions.map((id) => {
                const def = quickActionRegistry[id];
                return (
                  <ToolbarButton
                    key={id}
                    icon={def.icon(18, c.textSecondary)}
                    label={def.label}
                    onPress={def.onPress}
                  />
                );
              })}
              <ToolbarButton
                icon={<Trash2 size={18} color={c.textSecondary} />}
                label={t('email_viewer.delete', 'Delete')}
                onPress={onDelete}
              />
              {showArchive && (
                <ToolbarButton
                  icon={<Archive size={18} color={c.textSecondary} />}
                  label={t('email_viewer.archive', 'Archive')}
                  onPress={onArchive}
                />
              )}
              {showMarkUnread && (
                <ToolbarButton
                  icon={
                    unread ? (
                      <MailOpen size={18} color={c.textSecondary} />
                    ) : (
                      <Mail size={18} color={c.textSecondary} />
                    )
                  }
                  label={unread ? t('email_viewer.read', 'Read') : t('email_viewer.unread', 'Unread')}
                  onPress={onToggleUnread}
                />
              )}
              <ToolbarButton
                icon={
                  <Star
                    size={18}
                    color={starred ? c.starred : c.textSecondary}
                    fill={starred ? c.starred : 'transparent'}
                  />
                }
                label={starred ? t('email_viewer.unstar', 'Unstar') : t('email_viewer.star', 'Star')}
                onPress={onToggleStar}
              />
              <ToolbarButton
                icon={<MoreVertical size={18} color={c.textSecondary} />}
                label={t('email_viewer.more', 'More')}
                onPress={() => setMoreMenuOpen(true)}
              />
            </>
          )}
        </ReaderActionBar>
      </View>

      {error && !email ? (() => {
        const activeRow = emails.find((e) => e.id === activeEmailId);
        const cachedSubject = subjectLine(activeRow?.subject || route.params.subject);
        const cachedSender = activeRow?.from?.[0];
        const cachedName = shownName(cachedSender);
        const cachedPreview = activeRow?.preview ? cleanPreview(activeRow.preview) : '';
        return (
          <View style={styles.pagerViewport}>
            <OfflineBanner />
            {(cachedSubject || cachedSender || cachedPreview) ? (
              <View style={styles.errorHeaderCard}>
                {cachedSubject ? (
                  <Text style={styles.errorSubject}>{cachedSubject}</Text>
                ) : null}
                {cachedSender ? (
                  <View style={styles.errorSenderRow}>
                    <SenderAvatar name={cachedSender.name} email={cachedSender.email} size={36} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.errorSenderName} numberOfLines={1}>
                        {cachedName || cachedSender.email}
                      </Text>
                      {cachedName && cachedSender.email ? (
                        <Text style={styles.errorSenderEmail} numberOfLines={1}>
                          {cachedSender.email}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                ) : null}
                {cachedPreview ? (
                  <Text style={styles.errorPreview} numberOfLines={3}>{cachedPreview}</Text>
                ) : null}
              </View>
            ) : null}
            <View style={styles.centered}>
              <Text style={styles.errorText}>{error.message}</Text>
              {error.canRetry ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onPress={() => {
                    setError(null);
                    setRetryNonce((n) => n + 1);
                  }}
                >
                  {t('common.retry', 'Retry')}
                </Button>
              ) : null}
            </View>
          </View>
        );
      })() : (
        <>
          <View style={styles.pagerViewport} onLayout={onPagerLayout}>
          {measuredWidth > 0 && (
          <ScrollView
            ref={pagerRef}
            style={[styles.pagerViewport, isRtl && styles.pagerLtr]}
            horizontal
            pagingEnabled
            // Else the first tap on the quick reply's Send only closes the keyboard.
            keyboardShouldPersistTaps="handled"
            showsHorizontalScrollIndicator={false}
            contentOffset={{ x: windowState.activeSlot * pageWidth, y: 0 }}
            onLayout={snapToActive}
            onContentSizeChange={snapToActive}
            scrollEnabled={!pagerLocked && kbObstruction === 0}
            onScrollBeginDrag={onDragBegin}
            onMomentumScrollEnd={onMomentumEnd}
          >
            {windowState.pages.map((item, slotIdx) => {
              const logicalIndex = windowState.logicalIndices[slotIdx];
              return (
              <View key={item.id} style={{ width: pageWidth, ...(isRtl ? styles.paneRtl : null) }}>
                {(item.id === activeEmailId || showNeighbours) && <EmailPane
                  id={item.id}
                  active={item.id === activeEmailId}
                  transitionEnded={transitionEnded}
                  showBody={showBody}
                  onBodySettled={item.id === activeEmailId ? releaseNeighbours : undefined}
                  threadIdHint={item.threadId}
                  email={showBody ? detailOf(item.id) ?? null : null}
                  row={item}
                  threadIds={
                    !disableThreading && showThread
                      ? threadIdsOf(detailOf(item.id)?.threadId ?? item.threadId)
                      : null
                  }
                  memberOf={memberOf}
                  threadSizeHint={!disableThreading ? threadSizeOf(item) : undefined}
                  threading={!disableThreading}
                  jmapAccountId={ownerAccountId}
                  currentMailboxRole={currentMailboxRole}
                  identities={identities}
                  themeOverrides={themeOverrides}
                  plainOverrides={plainOverrides}
                  onShowFormatted={showFormatted}
                  ensureDetail={ensureDetail}
                  ensureDetails={ensureDetails}
                  ensureThread={ensureThread}
                  scheduleMarkRead={scheduleMarkRead}
                  styles={styles}
                  bottomBarHeight={bottomBarHeight}
                  subjectStar={!wideWindow}
                  kbObstruction={item.id === activeEmailId ? kbObstruction : 0}
                  onToggleStar={toggleStarFor}
                  onAddressPress={setAddressSheet}
                  onEmailPatched={onEmailPatched}
                  onReply={navigateCompose}
                  onSwipe={(dir) => goToIndex(logicalIndex + ((isRtl ? dir === 'prev' : dir === 'next') ? 1 : -1))}
                  onZoomChange={(z) => setPagerLocked(z.pinching || z.zoomed)}
                />}
              </View>
              );
            })}
          </ScrollView>
          )}
          </View>

          {/* Bottom action bar (hidden while keyboard is up so quick reply stays visible) */}
          {kbObstruction === 0 && (
            <ReaderActionBar style={[styles.bottomBar, { paddingBottom: Math.max(insets.bottom, 4), paddingLeft: insets.left, paddingRight: insets.right }]}>
              {paged && (
                <BottomBarButton
                  icon={<ChevronLeft size={20} color={c.textMuted} />}
                  label={t('email_viewer.previous', 'Prev')}
                  onPress={prevEmail ? () => goToIndex(currentIndex - 1) : undefined}
                  disabled={!prevEmail}
                />
              )}
              {bottomActions.map((id) => {
                const def = quickActionRegistry[id];
                return (
                  <BottomBarButton
                    key={id}
                    icon={def.icon(20, c.textSecondary)}
                    label={def.label}
                    onPress={def.available ? def.onPress : undefined}
                    disabled={!def.available}
                  />
                );
              })}
              {paged && (
                <BottomBarButton
                  icon={<ChevronRight size={20} color={c.textMuted} />}
                  label={t('email_viewer.next', 'Next')}
                  onPress={nextEmail ? () => goToIndex(currentIndex + 1) : undefined}
                  disabled={!nextEmail}
                />
              )}
            </ReaderActionBar>
          )}
        </>
      )}

      <MountWhenOpened open={moreMenuOpen}>
        <MoreMenuSheet
          visible={moreMenuOpen}
          onClose={() => setMoreMenuOpen(false)}
          unread={unread}
          canArchive={canArchive}
          canMarkUnread={true}
          canMove={!!sourceMailbox}
          showSpam={canToggleSpam}
          isInJunk={isInJunk}
          onReportPhishing={canReportPhishing ? onReportPhishing : undefined}
          onRestore={restoreTo ? () => onMoveToMailbox(restoreTo) : undefined}
          canViewSource={!!email?.blobId}
          canExport={!!email?.blobId}
          canTag
          renderDark={activeRenderDark}
          plainView={activeHasHtml ? activePlainView : null}
          onTogglePlainView={() => {
            setMoreMenuOpen(false);
            if (!email) return;
            setPlainOverrides((prev) => ({ ...prev, [email.id]: !activePlainView }));
          }}
          hasSender={!!email?.from?.[0]?.email}
          onArchive={() => { setMoreMenuOpen(false); onArchive(); }}
          onToggleUnread={() => { setMoreMenuOpen(false); onToggleUnread(); }}
          onMove={() => { setMoveTargetMode('message'); setMoreMenuOpen(false); setMoveMenuOpen(true); }}
          onMoveConversation={hasConversation && !!sourceMailbox ? () => { setMoveTargetMode('conversation'); setMoreMenuOpen(false); setMoveMenuOpen(true); } : undefined}
          onDeleteConversation={hasConversation && !!sourceMailbox ? onDeleteConversation : undefined}
          onTag={() => { setMoreMenuOpen(false); setTagMenuOpen(true); }}
          onToggleSpam={onToggleSpam}
          onToggleTheme={() => {
            setMoreMenuOpen(false);
            if (!email) return;
            setThemeOverrides((prev) => ({ ...prev, [email.id]: activeRenderDark ? 'light' : 'dark' }));
          }}
          onSenderActions={() => {
            setMoreMenuOpen(false);
            const from = email?.from?.[0];
            if (from) setAddressSheet(from);
          }}
          onForwardAsAttachment={onForwardAsAttachment}
          // Rules go into the own account's filters; a shared account's are not the user's to set.
          onRules={!ownerAccountId && email && isSieveSupported() ? () => { setMoreMenuOpen(false); setRulesOpen(true); } : undefined}
          onViewSource={() => {
            setMoreMenuOpen(false);
            if (email?.blobId) {
              navigation.navigate('EmailSource', {
                emailId: email.id,
                blobId: email.blobId,
                subject: email.subject,
                jmapAccountId: ownerAccountId,
              });
            }
          }}
          onPrint={printingAllowed && email ? () => { setMoreMenuOpen(false); printMessage(email); } : undefined}
          onExport={async () => {
            setMoreMenuOpen(false);
            if (!email?.blobId) return;
            try {
              await shareEmailEml(email.blobId, email, undefined, ownerAccountId);
            } catch (e) {
              Alert.alert(t('email_viewer.export_failed', 'Export failed'), e instanceof Error ? e.message : String(e));
              return;
            }
            // Post-export action (webmail `postExportAction`): file the message
            // away once the export is out.
            if (postExportAction === 'archive') onArchive();
            else if (postExportAction === 'trash') onDelete();
          }}
        />
      </MountWhenOpened>

      <MountWhenOpened open={moveMenuOpen}>
        <MoveSheet
          visible={moveMenuOpen}
          onClose={() => { setMoveMenuOpen(false); setMoveTargetMode('message'); }}
          mailboxes={scopedMailboxes}
          currentMailboxId={moveTargetMode === 'conversation' ? null : (sourceMailbox?.id ?? null)}
          onPick={onMoveToMailbox}
        />
      </MountWhenOpened>

      <MountWhenOpened open={tagMenuOpen}>
        <TagMenuSheet
          visible={tagMenuOpen}
          onClose={() => setTagMenuOpen(false)}
          keywords={keywordDefs}
          activeKeywords={email?.keywords ?? {}}
          onToggle={onToggleKeyword}
          allowNewTag={!ownerAccountId}
        />
      </MountWhenOpened>

      <MountWhenOpened open={!!addressSheet}>
        <AddressActionSheet address={addressSheet} onClose={() => setAddressSheet(null)} />
      </MountWhenOpened>
      <MountWhenOpened open={rulesOpen}>
        <QuickRuleSheet visible={rulesOpen} email={email ?? null} mailboxes={scopedMailboxes} sourceMailboxId={sourceMailbox?.id ?? null} onClose={() => setRulesOpen(false)} />
      </MountWhenOpened>
    </SafeAreaView>
  );
}

interface EmailPaneProps {
  id: string;
  /** The page on screen; its neighbours are only pre-rendered. */
  active: boolean;
  transitionEnded: boolean;
  showBody: boolean;
  /** The page's body loaded and reported its height. */
  onBodySettled?: () => void;
  threadIdHint?: string;
  email: Email | null;
  /** The page as the pager lists it: a list row, or just the id for one handed over by id. */
  row: Email;
  /** Ids of the whole conversation (oldest first) once fetched; null = not (yet) loaded. */
  threadIds: string[] | null;
  /** A conversation member: its full copy when held, else its header. */
  memberOf: (threadId: string, id: string) => Email | undefined;
  /** How many messages the list says the conversation has, when it knows. */
  threadSizeHint?: number;
  threading: boolean;
  jmapAccountId?: string;
  currentMailboxRole: string | null;
  identities: Identity[];
  themeOverrides: Record<string, 'light' | 'dark'>;
  plainOverrides: Record<string, boolean>;
  onShowFormatted: (email: Email) => void;
  ensureDetail: (id: string) => Promise<Email | null>;
  ensureDetails: (ids: string[]) => void;
  ensureThread: (threadId: string) => Promise<void>;
  scheduleMarkRead: (email: Email) => () => void;
  styles: ReturnType<typeof makeStyles>;
  bottomBarHeight: number;
  subjectStar: boolean;
  kbObstruction: number;
  onToggleStar: (email: Email) => void;
  onAddressPress: (address: EmailAddress) => void;
  onEmailPatched: (email: Email) => void;
  onReply: (mode: 'reply' | 'replyAll' | 'forward', email: Email, typed?: string) => void;
  onSwipe: (direction: 'prev' | 'next') => void;
  onZoomChange: (zoom: { pinching: boolean; zoomed: boolean }) => void;
}

const NO_IDS: ReadonlySet<string> = new Set();

// One swipeable page: the subject plus either a single message or the whole
// conversation as collapsible cards (newest + unread expanded, mark-read on
// expand). The pager keeps three of these mounted (prev, current, next) so a
// swipe slides ready content into view. A conversation is listed from its
// members' headers; bodies are only downloaded for the cards that are open.
function EmailPane({
  id, active, transitionEnded, showBody, onBodySettled, threadIdHint, email, row, threadIds, memberOf, threadSizeHint,
  threading, jmapAccountId, currentMailboxRole, identities, themeOverrides, plainOverrides, onShowFormatted,
  ensureDetail, ensureDetails,
  ensureThread, scheduleMarkRead, styles, bottomBarHeight, subjectStar, kbObstruction, onToggleStar, onAddressPress,
  onEmailPatched, onReply, onSwipe, onZoomChange,
}: EmailPaneProps) {
  const c = useColors();
  const t = useLocaleStore((s) => s.t);
  // The quick reply box can be turned off (webmail #1370).
  const quickReplyEnabled = useSettingsStore((s) => s.quickReplyEnabled);
  const readingWidth = useSettingsStore((s) => s.readingWidth);
  const dateFormat = useSettingsStore((s) => s.dateFormat);
  const dateLocale = useSettingsStore((s) => s.dateLocale);
  const timeFormat = useSettingsStore((s) => s.timeFormat);
  const locale = useLocaleStore((s) => s.locale);
  const authAccountId = useAuthStore((s) => s.activeAccountId);
  const persistedAccountId = useAccountStore((s) => s.activeAccountId);
  const activeAccountId = authAccountId ?? persistedAccountId;
  const authUsername = useAuthStore((s) => s.username);
  const accounts = useAccountStore((s) => s.accounts);
  const activeAccount = accounts.find((a) => a.id === activeAccountId);
  const activeAccountName = activeAccount?.displayName || activeAccount?.email || authUsername || '';
  const activeAccountEmail = activeAccount?.email || authUsername || '';
  // The message the open quick reply answers, null while none is open.
  const [replyStartedOn, setReplyStartedOn] = React.useState<string | null>(null);
  const [showDockedMessage, setShowDockedMessage] = React.useState(false);
  React.useEffect(() => {
    setReplyStartedOn(null);
    setShowDockedMessage(false);
  }, [id]);
  const layout = useLayout();
  const scaledType = useTypography();
  const textFactor = mailTextFactor(scaledType.body.fontSize / tokenTypography.body.fontSize, PixelRatio.getFontScale());
  const reading = readingLayout(readingWidth, layout, textFactor);
  // An encrypted message whose sender obscured the subject (RFC 9788).
  const protectedSubject = useProtectedSubject(email);
  // Freeze the pane's vertical scroll while a pinch is in flight so a two-
  // finger zoom can't fling the page.
  const [pinching, setPinching] = React.useState(false);
  // Which cards are open. Seeded once the conversation arrives: the opened
  // message, the newest one and every unread one, like the webmail.
  const [expanded, setExpanded] = React.useState<Set<string> | null>(null);
  const readTimers = React.useRef(new Map<string, () => void>()).current;

  // The screen loads the neighbours' details itself, both in one request.
  React.useEffect(() => {
    if (!email && active) void ensureDetail(id);
  }, [id, email, active, ensureDetail]);

  // Also run for a conversation already held: it is checked against the
  // account's Email state (and refetched only when that moved on).
  const threadId = email?.threadId ?? threadIdHint;
  // The conversation this page has seen loaded from the server for this open.
  const [freshThreadId, setFreshThreadId] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!threading || !threadId) return;
    let gone = false;
    void ensureThread(threadId).then(() => { if (!gone) setFreshThreadId(threadId); });
    return () => { gone = true; };
  }, [threading, threadId, ensureThread]);

  // Seeded once the message itself is known: before that `threadId` may be
  // a guess (a page handed over by id only carries the opened one's). And
  // once the conversation was read from the server for this open: a copy
  // held from an earlier one shows at once, but with the read state of then,
  // so messages marked unread elsewhere since stayed closed (and unread).
  React.useEffect(() => {
    if (!email || !threadIds || !threadId || expanded || freshThreadId !== threadId) return;
    const seed = new Set<string>();
    for (const mid of threadIds) {
      const m = memberOf(threadId, mid);
      if (m && !m.keywords?.$seen) seed.add(mid);
    }
    seed.add(id);
    if (threadIds.length > 0) seed.add(threadIds[threadIds.length - 1]);
    setExpanded(seed);
  }, [email, threadIds, threadId, expanded, freshThreadId, memberOf, id]);

  // Bodies of the open cards, in one request, and kept while the cards are open.
  React.useEffect(() => {
    if (!expanded || !threadIds || threadIds.length < 2) return;
    const open = threadIds.filter((mid) => expanded.has(mid));
    const release = holdDetails(open, jmapAccountId);
    ensureDetails(open);
    return release;
  }, [expanded, threadIds, ensureDetails, jmapAccountId]);

  React.useEffect(() => () => { readTimers.forEach((cancel) => cancel()); readTimers.clear(); }, [readTimers]);

  // The unread cards the conversation opens with are read like a card opened
  // by hand (webmail autoMarkExpandedThreadAsRead): after the "Mark as read"
  // delay, and not when the card is closed first. Only on the page shown:
  // the pager keeps its neighbours mounted, and swiping away before the
  // delay is up leaves them unread, as it does a single message. Without
  // this they showed open but stayed unread, and the folder kept counting
  // them while the list, one row per conversation, showed none.
  const openCardsScheduled = React.useRef(false);
  React.useEffect(() => {
    if (!active) {
      readTimers.forEach((cancel) => cancel());
      readTimers.clear();
      openCardsScheduled.current = false;
      return;
    }
    if (!expanded || !threadId || openCardsScheduled.current) return;
    openCardsScheduled.current = true;
    for (const mid of expanded) {
      if (mid === id || readTimers.has(mid)) continue;
      const m = memberOf(threadId, mid);
      if (m && !m.keywords?.$seen) readTimers.set(mid, scheduleMarkRead(m));
    }
  }, [active, expanded, threadId, id, memberOf, scheduleMarkRead, readTimers]);

  // Members waiting for a scheduled send: no Reply on them, and the quick
  // reply answers the newest message that is neither one nor a draft (#1404).
  const [scheduledIds, setScheduledIds] = React.useState<ReadonlySet<string>>(NO_IDS);
  const isConversation = !!threadIds && threadIds.length > 1;
  React.useEffect(() => {
    if (!active || !threading || !threadId || !isConversation) return undefined;
    let cancelled = false;
    void scheduledEmailIdsInThread(threadId, jmapAccountId).then((ids) => {
      if (!cancelled) setScheduledIds(ids.size > 0 ? ids : NO_IDS);
    });
    return () => { cancelled = true; };
  }, [active, threading, threadId, isConversation, jmapAccountId]);

  // Keeps the quick reply in view while the keyboard opens. Above the
  // skeleton's early return: a page opened by id alone (a notification)
  // renders the skeleton first, and a hook after it crashed the app.
  const scrollRef = React.useRef<ScrollView>(null);
  const isInputFocused = React.useRef(false);
  const cardsTopRef = React.useRef(0);
  const cardFrameTopRef = React.useRef(0);
  // The cards above the open one settle over a few frames (their rows fill
  // in), so the reveal waits until the open card stops moving, gives up
  // after a moment, and never fights a scroll the user started.
  const revealDoneRef = React.useRef(false);
  const revealTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedAtRef = React.useRef(Date.now());
  const viewportHeightRef = React.useRef(0);
  const revealOpenedCard = React.useCallback((cardY: number) => {
    if (revealDoneRef.current || Date.now() - mountedAtRef.current > REVEAL_WINDOW_MS) return;
    if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
    revealTimerRef.current = setTimeout(() => {
      if (revealDoneRef.current) return;
      // Only when the card starts low on the screen (a short conversation
      // is fine as it is); keep the bottom of the previous card in sight so
      // it reads as a thread.
      const top = cardFrameTopRef.current + cardsTopRef.current + cardY;
      if (top < viewportHeightRef.current * 0.6) return;
      scrollRef.current?.scrollTo({ y: top - OPENED_CARD_PEEK, animated: false });
    }, 250);
  }, []);
  const stopReveal = React.useCallback(() => {
    revealDoneRef.current = true;
    if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
  }, []);
  React.useEffect(() => stopReveal, [stopReveal]);
  // A flick the body reports while this pane was being dragged was a scroll:
  // on iOS the drag moves the body under the finger, so the body can't tell
  // the two apart itself (#185).
  const [swipeGuard] = React.useState(createPaneSwipeGuard);
  const lastScrollYRef = React.useRef(0);
  const onPaneDragBegin = React.useCallback(() => {
    swipeGuard.noteDrag();
    stopReveal();
  }, [swipeGuard, stopReveal]);
  const onPaneDragEnd = React.useCallback(() => {
    swipeGuard.noteDragEnd();
  }, [swipeGuard]);
  const onPaneScroll = React.useCallback((e: { nativeEvent: { contentOffset: { y: number } } }) => {
    const y = e.nativeEvent.contentOffset.y;
    if (Math.abs(y - lastScrollYRef.current) > 0.5) {
      lastScrollYRef.current = y;
      swipeGuard.noteScroll();
    }
  }, [swipeGuard]);
  const onBodySwipe = React.useCallback((dir: 'prev' | 'next', durationMs?: number) => {
    if (swipeGuard.accept(durationMs)) onSwipe(dir);
  }, [swipeGuard, onSwipe]);
  React.useEffect(() => {
    if (kbObstruction > 0 && isInputFocused.current) {
      setTimeout(() => {
        scrollRef.current?.scrollToEnd({ animated: true });
      }, 50);
    }
  }, [kbObstruction]);

  // Mark-as-read is scheduled here, not in the state updater: React may run
  // an updater twice, and the read mark re-renders the viewer, which must
  // not happen while this pane renders. Collapsing a card before the delay
  // is up leaves it unread, like swiping away from a message.
  const toggleCard = (mid: string) => {
    const opening = !(expanded?.has(mid) ?? false);
    readTimers.get(mid)?.();
    readTimers.delete(mid);
    if (opening && mid !== id) {
      const m = threadId ? memberOf(threadId, mid) : undefined;
      if (m) readTimers.set(mid, scheduleMarkRead(m));
    }
    setExpanded((prev) => {
      const next = new Set(prev ?? []);
      if (opening) next.add(mid);
      else next.delete(mid);
      return next;
    });
  };

  // Until the message itself is here, its list row paints the subject and
  // header (sender, date, avatar); only a page handed over by id alone
  // (notification, deep link) starts as a skeleton.
  const shown = email ?? (row.receivedAt ? row : null);
  if (!shown) {
    return <EmailPaneSkeleton styles={styles} />;
  }

  const subject = subjectLine(protectedSubject ?? shown.subject) || t('email_viewer.no_subject', '(No Subject)');
  const conversation = threading && threadId && threadIds && threadIds.length > 1
    ? threadIds.map((mid) => memberOf(threadId, mid)).filter((m): m is Email => !!m)
    : null;
  const threadLoading = threading && !!threadId && !threadIds;
  // While the conversation loads, the size the list knows for it holds the
  // older cards' places, so the opened message does not move when they come.
  const pendingCards = !conversation && threadLoading && threadSizeHint && threadSizeHint > 1
    ? threadSizeHint - 1
    : 0;
  const asConversation = !!conversation || pendingCards > 0;
  // A single message goes through the same card list (bare), so its content
  // and WebView stay mounted when a conversation arrives around it.
  const members = conversation ?? [shown];
  const firstOpenId = conversation?.find((m) => expanded?.has(m.id) ?? m.id === id)?.id;
  const newest = quickReplyTarget(conversation ?? (email ? [email] : []), scheduledIds, replyStartedOn);
  // Closed when its message left the conversation, so the text never goes to
  // another one unasked.
  const replyDocked = !!newest && newest.id === replyStartedOn;
  // The quick reply quotes the message, so it waits for the newest one's body.
  const newestLoaded = !!newest && !!peekDetail(newest.id, jmapAccountId);
  const onPaneZoom = (z: { pinching: boolean; zoomed: boolean }) => {
    setPinching(z.pinching);
    onZoomChange(z);
  };

  const bottomPadding = kbObstruction > 0
    ? kbObstruction + spacing.md
    : bottomBarHeight + spacing.lg;

  const handleQuickReplyFocus = () => {
    isInputFocused.current = true;
    setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 100);
  };

  const handleQuickReplyBlur = () => {
    isInputFocused.current = false;
  };

  const canQuickReply = quickReplyEnabled && !!newest && newestLoaded && !newest.keywords?.$draft && !!newest.from?.[0]?.email;
  const hideMessagesForDock = canQuickReply && replyDocked && !showDockedMessage;
  const replySenderName = shownName(newest?.from?.[0]) || newest?.from?.[0]?.email || '';
  const replyExcerpt = singleLine(cleanPreview(newest?.preview)) || subject;
  const replyDate = newest?.receivedAt
    ? formatListDate(newest.receivedAt, { dateFormat, dateLocale, timeFormat, locale, t })
    : '';

  const paneBody = (
    <>
      {/* Subject block */}
      <View style={styles.subjectBlock}>
        <View style={styles.subjectRow}>
          <Text style={styles.subjectText}>{subject}</Text>
          {/* In the row, so the page does not shift when the conversation arrives. */}
          {threadLoading && (
            <ActivityIndicator
              size="small"
              color={c.textMuted}
              style={styles.subjectSpinner}
              accessibilityLabel={t('threads.loading', 'Loading conversation...')}
            />
          )}
          {asConversation ? (
            <View style={styles.threadCount}>
              <Text style={styles.threadCountText}>{conversation ? conversation.length : threadSizeHint}</Text>
            </View>
          ) : subjectStar && (
            <Pressable
              onPress={email ? () => onToggleStar(email) : undefined}
              hitSlop={8}
              style={styles.subjectStar}
              accessibilityRole="button"
              accessibilityLabel={shown.keywords?.$flagged ? t('email_viewer.unstar', 'Unstar') : t('email_viewer.star', 'Star')}
            >
              <Star
                size={18}
                color={shown.keywords?.$flagged ? c.starred : c.textMuted}
                fill={shown.keywords?.$flagged ? c.starred : 'transparent'}
              />
            </Pressable>
          )}
        </View>
      </View>

      {hideMessagesForDock && (
        <Pressable
          onPress={() => setShowDockedMessage(true)}
          style={styles.dockedMessageBar}
          accessibilityRole="button"
          accessibilityLabel={t('mail_p2_conv.show_message', 'Show the message')}
        >
          <Text style={styles.dockedMessageSender} numberOfLines={1}>{replySenderName}</Text>
          <Text style={styles.dockedMessageExcerpt} numberOfLines={1}>{replyExcerpt}</Text>
          {!!replyDate && <Text style={styles.dockedMessageDate}>{replyDate}</Text>}
          <ChevronDown size={16} color={c.textMuted} />
        </Pressable>
      )}

      <View
        style={[asConversation ? undefined : styles.paneFill, hideMessagesForDock && styles.hidden]}
        onLayout={(e) => { cardsTopRef.current = e.nativeEvent.layout.y; }}
      >
        {Array.from({ length: pendingCards }, (_, i) => <ThreadCardPlaceholder key={`pending-${i}`} />)}
        {members.map((m) => {
          const open = !asConversation || (expanded?.has(m.id) ?? m.id === id);
          // An open card without its body yet shows its header over placeholder lines.
          const full = transitionEnded || (showBody && m.id === id) ? peekDetail(m.id, jmapAccountId) : undefined;
          const card = (
            <ThreadMessageCard
              bare={!asConversation}
              fill={!asConversation}
              readingColumn={reading?.column}
              email={full ?? m}
              expanded={open}
              replyActions={cardReplyActions(m, !!full, scheduledIds)}
              deferBody={!full || (Platform.OS === 'android' && !active)}
              onBodySettled={onBodySettled}
              onToggleExpanded={() => toggleCard(m.id)}
              onReply={onReply}
              jmapAccountId={jmapAccountId}
              identities={identities}
              currentMailboxRole={currentMailboxRole}
              active={active}
              themeOverride={themeOverrides[m.id] ?? null}
              plainView={plainOverrides[m.id] ?? null}
              onShowFormatted={onShowFormatted}
              onSwipe={onBodySwipe}
              onZoomChange={onPaneZoom}
              onToggleStar={onToggleStar}
              onAddressPress={onAddressPress}
              onEmailPatched={onEmailPatched}
            />
          );
          // In a long conversation the open messages (the opened one, and
          // unread ones) sit below the older, collapsed cards. Bring the first
          // open card into view once, like Gmail, instead of opening on the
          // oldest message. Only collapsed rows sit above it, so its place
          // doesn't move as message bodies load.
          // Every card sits in the same wrapper, whichever is the first open
          // one: a card whose element type changed would remount, and with it
          // its WebView (a reload and a flash when the conversation arrives).
          return (
            <View
              key={m.id}
              style={asConversation ? undefined : styles.paneFill}
              onLayout={conversation && m.id === firstOpenId
                ? (e) => revealOpenedCard(e.nativeEvent.layout.y)
                : undefined}
            >
              {card}
            </View>
          );
        })}
      </View>

      <View style={[styles.quickReplySlot, hideMessagesForDock && styles.quickReplySlotDocked]}>
        {canQuickReply && newest && !replyDocked && (
          <Pressable
            onPress={() => {
              setReplyStartedOn(newest.id);
              setShowDockedMessage(false);
            }}
            style={styles.replyPromptBar}
            accessibilityRole="button"
            accessibilityLabel={t('compose_words.quick_reply_to', 'Reply to {names}…', { names: replySenderName })}
          >
            <SenderAvatar name={activeAccountName} email={activeAccountEmail} size={32} disableImages />
            <View style={styles.replyPromptField}>
              <Text style={styles.replyPromptText} numberOfLines={1}>
                {t('compose_words.quick_reply_to', 'Reply to {names}…', { names: replySenderName })}
              </Text>
            </View>
          </Pressable>
        )}
        {canQuickReply && newest && replyDocked && showDockedMessage && (
          <Pressable
            onPress={() => setShowDockedMessage(false)}
            style={styles.dockBackBar}
            accessibilityRole="button"
            accessibilityLabel={t('mail_p2_conv.back_to_reply', 'Back to your reply')}
          >
            <ChevronUp size={16} color={c.textMuted} />
            <Text style={styles.dockBackText}>{t('mail_p2_conv.back_to_reply', 'Back to your reply')}</Text>
          </Pressable>
        )}
        {canQuickReply && newest && replyDocked && (
          <View style={showDockedMessage ? styles.hidden : styles.paneFill}>
            <QuickReplyBox
              email={newest}
              jmapAccountId={jmapAccountId}
              autoFocus={!showDockedMessage}
              docked
              onCancel={() => {
                setReplyStartedOn(null);
                setShowDockedMessage(false);
              }}
              // The text typed so far moves into the full composer.
              onMoreOptions={(draft) => {
                setReplyStartedOn(null);
                setShowDockedMessage(false);
                onReply('reply', newest, draft);
              }}
              onSent={(sent) => {
                setReplyStartedOn(null);
                setShowDockedMessage(false);
                onEmailPatched(sent);
              }}
              onFocus={handleQuickReplyFocus}
              onBlur={handleQuickReplyBlur}
            />
          </View>
        )}
      </View>
    </>
  );

  return (
    <ScrollView
      ref={scrollRef}
      style={[styles.scroll, reading && styles.readingCardPage]}
      // At least a page tall: a single message's body takes the space below
      // its header, and the quick reply stays at the bottom however the body
      // grows or shrinks once it has measured itself.
      contentContainerStyle={[styles.paneContent, reading && styles.readingCardPageContent, { paddingBottom: bottomPadding }]}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      onScrollBeginDrag={onPaneDragBegin}
      onScrollEndDrag={onPaneDragEnd}
      onScroll={onPaneScroll}
      scrollEventThrottle={16}
      onLayout={(e) => { viewportHeightRef.current = e.nativeEvent.layout.height; }}
      scrollEnabled={!pinching}
    >
      <View
        style={reading ? [styles.readingCard, { maxWidth: reading.cardWidth }] : styles.paneFill}
        onLayout={(e) => { cardFrameTopRef.current = e.nativeEvent.layout.y; }}
      >
        {paneBody}
      </View>
      <Watermark />
    </ScrollView>
  );
}

// Placeholder mimicking the pane layout (subject, sender, body lines) shown
// while a message's detail is loading. One pulsing opacity over static bones
// keeps it cheap enough to also sit in the off-screen neighbour panes.
function EmailPaneSkeleton({ styles }: { styles: ReturnType<typeof makeStyles> }) {
  const pulse = React.useRef(new Animated.Value(0.55)).current;
  React.useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 600, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0.55, duration: 600, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  const bodyLineWidths = ['92%', '100%', '85%', '96%', '60%', '88%', '74%', '40%'] as const;

  return (
    <Animated.View style={[styles.scroll, { opacity: pulse }]}>
      <View style={styles.subjectBlock}>
        <View style={[styles.skeletonBone, { height: 20, width: '88%' }]} />
      </View>
      <View style={styles.skeletonSender}>
        <View style={styles.skeletonAvatar} />
        <View style={{ flex: 1 }}>
          <View style={[styles.skeletonBone, { height: 14, width: '55%' }]} />
          <View style={[styles.skeletonBone, { height: 11, width: '70%', marginTop: 6 }]} />
          <View style={[styles.skeletonBone, { height: 11, width: '45%', marginTop: 6 }]} />
        </View>
      </View>
      <View style={styles.skeletonBody}>
        {bodyLineWidths.map((w, i) => (
          <View key={i} style={[styles.skeletonBone, { height: 12, width: w }]} />
        ))}
      </View>
    </Animated.View>
  );
}

interface MoreMenuSheetProps {
  visible: boolean;
  onClose: () => void;
  unread: boolean;
  canArchive: boolean;
  canMarkUnread: boolean;
  canMove: boolean;
  canTag: boolean;
  showSpam: boolean;
  isInJunk: boolean;
  canViewSource: boolean;
  canExport: boolean;
  renderDark: boolean;
  /** The active message read as plain text; null when it has no HTML to switch from. */
  plainView: boolean | null;
  onTogglePlainView: () => void;
  hasSender: boolean;
  onArchive: () => void;
  onToggleUnread: () => void;
  onMove: () => void;
  onMoveConversation?: () => void;
  onDeleteConversation?: () => void;
  onTag: () => void;
  onToggleSpam: () => void;
  /** Report phishing; absent while the organisation set no report address. */
  onReportPhishing?: () => void;
  /** Restore a message in Trash; absent elsewhere. */
  onRestore?: () => void;
  onToggleTheme: () => void;
  onSenderActions: () => void;
  onForwardAsAttachment: () => void;
  /** Make a filter rule from the message; absent where none can be made. */
  onRules?: () => void;
  onViewSource: () => void;
  /** Absent while the organisation doesn't allow printing. */
  onPrint?: () => void;
  onExport: () => void;
}

function MoreMenuSheet({
  visible, onClose, unread, canArchive, canMarkUnread, canMove, canTag,
  showSpam, isInJunk, canViewSource, canExport, renderDark, plainView, onTogglePlainView, hasSender,
  onArchive, onToggleUnread, onMove, onMoveConversation, onDeleteConversation, onTag, onToggleSpam, onReportPhishing, onRestore, onToggleTheme, onSenderActions,
  onForwardAsAttachment, onRules, onViewSource, onPrint, onExport,
}: MoreMenuSheetProps) {
  const c = useColors();
  const scaledType = useTypography();
  const styles = React.useMemo(() => makeStyles(c, scaledType), [c, scaledType]);
  const t = useLocaleStore((s) => s.t);
  const insets = useSafeAreaInsets();
  const slideY = React.useRef(new Animated.Value(600)).current;
  // Centred on a wide window, clear of side insets in landscape.
  const sheetInsets = useSheetInsets();
  const overlayOpacity = React.useRef(new Animated.Value(0)).current;
  const dragHandlers = useSheetDrag({ slideY, closedY: 600, onClose });

  React.useEffect(() => {
    if (visible) {
      Animated.parallel([
        Animated.timing(slideY, { toValue: 0, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
        Animated.timing(overlayOpacity, { toValue: 1, duration: 220, useNativeDriver: true }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(slideY, { toValue: 600, duration: 180, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
        Animated.timing(overlayOpacity, { toValue: 0, duration: 180, useNativeDriver: true }),
      ]).start();
    }
  }, [visible, slideY, overlayOpacity]);

  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS} visible={visible} transparent animationType="none" onRequestClose={onClose} statusBarTranslucent>
      <Animated.View style={[styles.sheetOverlay, { opacity: overlayOpacity }]}>
        <Pressable style={styles.sheetOverlayPress} onPress={onClose} />
      </Animated.View>
      <Animated.View
        style={[
          styles.sheet,
          { paddingBottom: Math.max(insets.bottom, spacing.md), transform: [{ translateY: slideY }], ...sheetInsets },
        ]}
      >
        <View {...dragHandlers}>
          <View style={styles.sheetHandleHit}>
            <View style={styles.sheetHandle} />
          </View>
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>{t('email_viewer.more_actions', 'More actions')}</Text>
            <Pressable
              onPress={onClose}
              hitSlop={10}
              style={styles.sheetClose}
              accessibilityRole="button"
              accessibilityLabel={t('common.close', 'Close')}
            >
              <X size={18} color={c.textSecondary} />
            </Pressable>
          </View>
        </View>
        <ScrollView style={styles.sheetScroll} bounces={false} keyboardShouldPersistTaps="handled">
          {canArchive && (
            <MoreMenuItem
              icon={<Archive size={18} color={c.textSecondary} />}
              label={t('email_viewer.archive', 'Archive')}
              onPress={onArchive}
            />
          )}
          {canMarkUnread && (
            <MoreMenuItem
              icon={
                unread ? (
                  <MailOpen size={18} color={c.textSecondary} />
                ) : (
                  <Mail size={18} color={c.textSecondary} />
                )
              }
              label={unread ? t('email_viewer.mark_read', 'Mark as read') : t('email_viewer.mark_unread', 'Mark as unread')}
              onPress={onToggleUnread}
            />
          )}
          {canMove && (
            <MoreMenuItem
              icon={<FolderInput size={18} color={c.textSecondary} />}
              label={t('email_viewer.move_to', 'Move to...')}
              onPress={onMove}
              trailing={<ChevronRight size={16} color={c.textMuted} />}
            />
          )}
          {onMoveConversation && (
            <MoreMenuItem
              icon={<FolderInput size={18} color={c.textSecondary} />}
              label={t('email_viewer.move_conversation', 'Move conversation to…')}
              onPress={onMoveConversation}
              trailing={<ChevronRight size={16} color={c.textMuted} />}
            />
          )}
          {onDeleteConversation && (
            <MoreMenuItem
              icon={<Trash2 size={18} color={c.error} />}
              label={t('email_viewer.delete_conversation', 'Delete conversation')}
              onPress={onDeleteConversation}
            />
          )}
          {canTag && (
            <MoreMenuItem
              icon={<Tag size={18} color={c.textSecondary} />}
              label={t('email_viewer.set_tag', 'Set tag')}
              onPress={onTag}
              trailing={<ChevronRight size={16} color={c.textMuted} />}
            />
          )}
          {showSpam && (
            <MoreMenuItem
              icon={
                isInJunk ? (
                  <ShieldCheck size={18} color={c.success} />
                ) : (
                  <ShieldAlert size={18} color={c.error} />
                )
              }
              label={isInJunk ? t('email_viewer.not_spam_short', 'Not spam') : t('email_viewer.spam.button_title', 'Report spam')}
              onPress={onToggleSpam}
            />
          )}
          {onRestore && (
            <MoreMenuItem
              icon={<Restore size={18} color={c.textSecondary} />}
              label={t('recover_deleted.restore', 'Restore')}
              onPress={onRestore}
            />
          )}
          {onReportPhishing && (
            <MoreMenuItem
              icon={<FishHook size={18} color={c.error} />}
              label={t('phishing_report.action', 'Report phishing…')}
              onPress={onReportPhishing}
            />
          )}
          {plainView !== null && (
            <MoreMenuItem
              icon={plainView ? <Type size={18} color={c.textSecondary} /> : <FileText size={18} color={c.textSecondary} />}
              label={plainView ? t('email_viewer.show_formatted', 'Show formatted') : t('email_viewer.show_as_plain_text', 'Show as plain text')}
              onPress={onTogglePlainView}
            />
          )}
          <MoreMenuItem
            icon={renderDark ? <Sun size={18} color={c.textSecondary} /> : <Moon size={18} color={c.textSecondary} />}
            label={renderDark ? t('email_viewer.view_light_mode', 'View in light mode') : t('email_viewer.view_dark_mode', 'View in dark mode')}
            onPress={onToggleTheme}
          />
          {hasSender && (
            <MoreMenuItem
              icon={<User size={18} color={c.textSecondary} />}
              label={t('email_viewer.sender_actions', 'Sender…')}
              onPress={onSenderActions}
              trailing={<ChevronRight size={16} color={c.textMuted} />}
            />
          )}
          {onRules && (
            <MoreMenuItem
              icon={<FilterCog size={18} color={c.textSecondary} />}
              label={t('context_menu.rules.title', 'Rules')}
              onPress={onRules}
              trailing={<ChevronRight size={16} color={c.textMuted} />}
            />
          )}
          {canExport && (
            <MoreMenuItem
              icon={<MailForward size={18} color={c.textSecondary} />}
              label={t('email_viewer.forward_as_attachment', 'Forward as attachment')}
              onPress={onForwardAsAttachment}
            />
          )}
          {canViewSource && (
            <MoreMenuItem
              icon={<Code size={18} color={c.textSecondary} />}
              label={t('email_viewer.view_source', 'View source')}
              onPress={onViewSource}
            />
          )}
          {onPrint && (
            <MoreMenuItem
              icon={<Printer size={18} color={c.textSecondary} />}
              label={t('email_viewer.print', 'Print')}
              onPress={onPrint}
            />
          )}
          {canExport && (
            <MoreMenuItem
              icon={<Download size={18} color={c.textSecondary} />}
              label={t('email_viewer.export_email', 'Export as .eml')}
              onPress={onExport}
            />
          )}
        </ScrollView>
      </Animated.View>
    </Modal>
  );
}

interface TagMenuSheetProps {
  visible: boolean;
  onClose: () => void;
  keywords: KeywordDef[];
  activeKeywords: Record<string, boolean>;
  onToggle: (token: string) => void;
  /** Offer "New tag" (not for a group account's message: see NewTagRow). */
  allowNewTag: boolean;
}

function TagMenuSheet({ visible, onClose, keywords, activeKeywords, onToggle, allowNewTag }: TagMenuSheetProps) {
  const c = useColors();
  const scaledType = useTypography();
  const styles = React.useMemo(() => makeStyles(c, scaledType), [c, scaledType]);
  const t = useLocaleStore((s) => s.t);
  // Above the taskbar, and above the keyboard while "New tag" is typed in.
  const bottomInset = useSheetBottomInset(visible);
  const slideY = React.useRef(new Animated.Value(500)).current;
  // Centred on a wide window, clear of side insets in landscape.
  const sheetInsets = useSheetInsets();
  const overlayOpacity = React.useRef(new Animated.Value(0)).current;
  const dragHandlers = useSheetDrag({ slideY, closedY: 500, onClose });

  React.useEffect(() => {
    if (visible) {
      Animated.parallel([
        Animated.timing(slideY, { toValue: 0, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
        Animated.timing(overlayOpacity, { toValue: 1, duration: 220, useNativeDriver: true }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(slideY, { toValue: 500, duration: 180, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
        Animated.timing(overlayOpacity, { toValue: 0, duration: 180, useNativeDriver: true }),
      ]).start();
    }
  }, [visible, slideY, overlayOpacity]);

  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS} visible={visible} transparent animationType="none" onRequestClose={onClose} statusBarTranslucent>
      <Animated.View style={[styles.sheetOverlay, { opacity: overlayOpacity }]}>
        <Pressable style={styles.sheetOverlayPress} onPress={onClose} />
      </Animated.View>
      <Animated.View
        style={[
          styles.sheet,
          { paddingBottom: Math.max(bottomInset, spacing.md), transform: [{ translateY: slideY }], ...sheetInsets },
        ]}
      >
        <View {...dragHandlers}>
          <View style={styles.sheetHandleHit}>
            <View style={styles.sheetHandle} />
          </View>
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>{t('email_viewer.tag', 'Tag')}</Text>
            <Pressable
              onPress={onClose}
              hitSlop={10}
              style={styles.sheetClose}
              accessibilityRole="button"
              accessibilityLabel={t('common.close', 'Close')}
            >
              <X size={18} color={c.textSecondary} />
            </Pressable>
          </View>
        </View>
        {/* Scrolls like the More sheet: a long tag list (or a landscape
            window) ran past the screen with no way to reach the last tags. */}
        <ScrollView style={styles.sheetScroll} bounces={false} keyboardShouldPersistTaps="handled">
          {keywords.length === 0 && (
            <Text style={{ ...typography.body, color: c.textMuted, paddingVertical: spacing.lg, paddingHorizontal: spacing.lg }}>
              {t('email_viewer.tag_no_matches', 'No matching tags')}
            </Text>
          )}
          {keywords.map((kw) => {
            const token = keywordToken(kw.id);
            const active = !!activeKeywords[token];
            const palette = c.tags[kw.color];
            return (
              <MoreMenuItem
                key={kw.id}
                icon={<View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: palette.dot }} />}
                label={kw.label}
                onPress={() => onToggle(token)}
                trailing={active ? <Check size={16} color={c.primary} /> : null}
              />
            );
          })}
          {/* "New tag" (webmail 19676a14f): made, saved and put on the message. */}
          {allowNewTag && <NewTagRow keywords={keywords} onCreated={onToggle} />}
        </ScrollView>
      </Animated.View>
    </Modal>
  );
}

function MoreMenuItem({
  icon, label, onPress, trailing,
}: { icon: React.ReactNode; label: string; onPress?: () => void; trailing?: React.ReactNode }) {
  const c = useColors();
  const scaledType = useTypography();
  const styles = React.useMemo(() => makeStyles(c, scaledType), [c, scaledType]);
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.moreItem, pressed && styles.moreItemPressed]}
    >
      <View style={styles.moreItemIcon}>{icon}</View>
      <Text style={styles.moreItemLabel}>{label}</Text>
      {trailing}
    </Pressable>
  );
}

function ToolbarButton({
  icon, label, onPress,
}: { icon: React.ReactNode; label: string; onPress?: () => void }) {
  const c = useColors();
  const scaledType = useTypography();
  const styles = React.useMemo(() => makeStyles(c, scaledType), [c, scaledType]);
  const mode = React.useContext(ReaderLabelMode);
  if (mode === 'measure') {
    return <View style={styles.toolbarAction}><Text style={styles.toolbarActionLabel}>{label}</Text></View>;
  }
  return (
    <Pressable
      onPress={onPress}
      style={[styles.toolbarAction, mode === 'overflow' && styles.iconOnlyAction]}
      accessibilityRole="button"
      hitSlop={6}
      accessibilityLabel={label}
    >
      {icon}
      {mode === 'labels' && <Text style={styles.toolbarActionLabel} numberOfLines={1}>{label}</Text>}
    </Pressable>
  );
}

function BottomBarButton({
  icon, label, onPress, disabled,
}: { icon: React.ReactNode; label: string; onPress?: () => void; disabled?: boolean }) {
  const c = useColors();
  const scaledType = useTypography();
  const styles = React.useMemo(() => makeStyles(c, scaledType), [c, scaledType]);
  const mode = React.useContext(ReaderLabelMode);
  if (mode === 'measure') {
    return <View style={styles.bottomBarBtn}><Text style={styles.bottomBarLabel}>{label}</Text></View>;
  }
  return (
    <Pressable
      onPress={disabled ? undefined : onPress}
      style={[styles.bottomBarBtn, styles.growingAction, disabled && styles.bottomBarBtnDisabled]}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      hitSlop={4}
      accessibilityLabel={label}
    >
      {icon}
      {mode === 'labels' && (
        <Text numberOfLines={1} style={[styles.bottomBarLabel, disabled && styles.bottomBarLabelDisabled]}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

function makeStyles(c: ThemePalette, typography: ScaledTypography = tokenTypography) {
  return StyleSheet.create({
  container: { flex: 1, backgroundColor: c.background },

  // Top toolbar
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.xs,
    paddingBottom: spacing.xs,
    backgroundColor: c.background,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  toolbarBack: {
    width: componentSizes.buttonLg,
    height: componentSizes.buttonLg,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
  },
  toolbarEmbedded: { justifyContent: 'flex-end' },
  toolbarActions: { flex: 1, flexDirection: 'row' },
  growingAction: { flexGrow: 1 },
  iconOnlyAction: { flex: 1, minWidth: 0, paddingHorizontal: 0 },
  toolbarAction: {
    minWidth: TOOLBAR_ACTION_MIN,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    minHeight: 44,
  },
  toolbarActionLabel: {
    ...typography.small,
    color: c.textSecondary,
  },

  // Content
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
    gap: spacing.md,
  },
  errorText: { ...typography.body, color: c.error, textAlign: 'center' },
  errorHeaderCard: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
    gap: spacing.sm,
  },
  errorSubject: { ...typography.h3, color: c.text },
  errorSenderRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  errorSenderName: { ...typography.bodyMedium, color: c.text },
  errorSenderEmail: { ...typography.caption, color: c.textSecondary },
  errorPreview: { ...typography.body, color: c.textSecondary },
  pagerViewport: { flex: 1, backgroundColor: c.background },
  pagerLtr: { direction: 'ltr' },
  paneRtl: { direction: 'rtl' },
  scroll: { flex: 1, backgroundColor: c.background },

  // Subject block
  subjectBlock: {
    backgroundColor: c.background,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  subjectRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  subjectStar: {
    paddingTop: 4,
  },
  // Webmail viewer on a phone: text-lg font-bold tracking-tight.
  subjectText: {
    flex: 1,
    // 18 / 26 at the default text size, scaled with it.
    fontSize: typography.h3.fontSize,
    fontWeight: '700',
    lineHeight: Math.round((26 * typography.h3.fontSize) / 18),
    color: c.text,
    letterSpacing: -0.2,
  },
  threadCount: {
    minWidth: 24,
    height: 24,
    borderRadius: 12,
    paddingHorizontal: 6,
    backgroundColor: c.surfaceHover,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  threadCountText: { ...typography.small, color: c.textSecondary, fontWeight: '600' },
  subjectSpinner: { marginTop: 6 },
  paneContent: { flexGrow: 1 },
  paneFill: { flexGrow: 1 },
  readingCardPage: { backgroundColor: c.surface },
  readingCardPageContent: { paddingHorizontal: READING_CARD_GUTTER, paddingTop: READING_CARD_GUTTER },
  readingCard: {
    width: '100%',
    alignSelf: 'center',
    backgroundColor: c.background,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.lg,
    overflow: 'hidden',
  },
  quickReplySlot: { marginTop: 'auto' },
  quickReplySlotDocked: { flex: 1, marginTop: 0 },
  hidden: { display: 'none' },
  replyPromptBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: c.border,
    backgroundColor: c.background,
  },
  replyPromptField: {
    flex: 1,
    minHeight: 40,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
  },
  replyPromptText: {
    ...typography.body,
    color: c.mutedForeground,
  },
  dockedMessageBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    height: 44,
    paddingHorizontal: spacing.lg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: c.border,
    backgroundColor: c.background,
  },
  dockedMessageSender: {
    ...typography.bodySemibold,
    color: c.text,
    maxWidth: '38%',
  },
  dockedMessageExcerpt: {
    ...typography.body,
    color: c.mutedForeground,
    flex: 1,
    minWidth: 0,
  },
  dockedMessageDate: {
    ...typography.caption,
    color: c.mutedForeground,
  },
  dockBackBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    height: 44,
    paddingHorizontal: spacing.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: c.border,
    backgroundColor: c.surface,
  },
  dockBackText: {
    ...typography.bodyMedium,
    color: c.textSecondary,
  },

  // Loading skeleton
  skeletonBone: {
    backgroundColor: c.surfaceHover,
    borderRadius: radius.xs,
  },
  skeletonSender: {
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  skeletonAvatar: {
    width: componentSizes.avatarMd,
    height: componentSizes.avatarMd,
    borderRadius: radius.full,
    backgroundColor: c.surfaceHover,
  },
  skeletonBody: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
    gap: spacing.sm,
  },

  // Bottom bar
  bottomBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'stretch',
    backgroundColor: c.background,
    borderTopWidth: 1,
    borderTopColor: c.border,
  },
  bottomBarBtn: {
    minWidth: 44,
    paddingHorizontal: spacing.xs,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.sm,
    gap: 4,
    minHeight: 44,
  },
  bottomBarBtnDisabled: {
    opacity: 0.4,
  },
  bottomBarLabel: {
    ...typography.small,
    color: c.textSecondary,
  },
  bottomBarLabelDisabled: {
    color: c.textMuted,
  },

  // Bottom sheet (More menu / Tag picker)
  sheetOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  sheetOverlayPress: { flex: 1 },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    maxHeight: '85%',
    backgroundColor: c.popover,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderTopWidth: 1,
    borderColor: c.border,
    paddingTop: spacing.sm,
  },
  sheetScroll: { flexGrow: 0 },
  sheetHandleHit: {
    alignItems: 'center',
    paddingTop: spacing.xs,
    paddingBottom: spacing.sm,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: c.border,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  sheetTitle: {
    ...typography.bodySemibold,
    color: c.text,
  },
  sheetClose: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.xs,
  },

  // More menu item
  moreItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    minHeight: 48,
  },
  moreItemPressed: { backgroundColor: c.surfaceHover },
  moreItemIcon: {
    width: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  moreItemLabel: {
    ...typography.body,
    color: c.text,
    flex: 1,
  },

  });
}
