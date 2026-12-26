import React from 'react';
import { View, Text, StyleSheet, FlatList, Pressable, TextInput, Image, ActivityIndicator, Modal, Platform, ScrollView, TouchableWithoutFeedback, Alert, Keyboard, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker';
import * as DocumentPicker from 'expo-document-picker';
import {
  Search, Filter, Square, SquareCheck, Minus, X,
  Star, Paperclip, Mail as MailIcon, MailOpen, Trash2, RotateCcw,
  Archive, FolderInput, Tag, Import, ArrowDownWideNarrow, ArrowUpNarrowWide,
  Pin, Reply, Forward, ShieldAlert, ShieldCheck, Folder, ArrowUpDown, Check, MoreVertical,
  Upload, Restore,
  Calendar,
} from '../components/icons';
import { HeaderMenuButton, screenHeaderRow } from '../components/ScreenHeader';
import { ComposeFab, LIST_BOTTOM_CLEARANCE } from '../components/ComposeFab';
import { GlobalSearchSheet } from '../components/search/GlobalSearchSheet';
import { ActionSheet } from '../components/email/ActionSheet';
import { SORT_CHOICES, sortChoiceChanges, sortChoiceFor, type SortChoiceKey } from '../lib/sort-choices';
import { orderForMailbox, sanitizeSortLevels } from '../lib/message-list-order';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { spacing, radius, typography, componentSizes, mix, type ThemePalette } from '../theme/tokens';
import { useColors, useResolvedTheme } from '../theme/colors';
import { useTypography, useDensity } from '../theme/dynamic';
import SidebarDrawer from '../components/SidebarDrawer';
import { MailListSubheader, MailPhoneHeader, MailSearchPill } from '../components/MailListHeader';
import SenderAvatar from '../components/SenderAvatar';
import { SwipeableRow } from '../components/SwipeableRow';
import { SwipeLockedFlatList } from '../components/SwipeLockedFlatList';
import { RowHoverActions, useRowHoverList } from '../components/RowHoverActions';
import { rowHoverActions, type RowHoverAction } from '../lib/row-hover-actions';
import { MoveSheet } from '../components/MoveSheet';
import { TagSheet } from '../components/TagSheet';
import { useTagUndoGroup } from '../lib/tag-undo-group';
import { selectAllA11y } from '../lib/select-all-a11y';
import { OfflineBanner } from '../components/OfflineBanner';
import { ServerStatusBanner } from '../components/ServerStatusBanner';
import { TrashRecoveryLink } from '../components/email/TrashRecoveryLink';
import { RetentionNotice } from '../components/email/RetentionNotice';
import {
  ListAttachmentChips, ListAttachmentOpener, useListAttachments, useListRowAttachments,
} from '../components/email/ListAttachmentChips';
import { showsPaperclip } from '../lib/list-attachments';
import { VerificationCodeChip, useListVerificationCode } from '../components/email/VerificationCodeChip';
import { useSenderWarning } from '../components/email/use-sender-warning';
import { brandIndicatorDomain } from '../lib/avatar-bimi';
import { useInternalMailDomains } from '../lib/avatar-internal-domains';
import { resolveMailListViewState } from '../lib/mail-list-empty-state';
import type { LoadListAttachments } from '../lib/list-attachments';
import { useNetworkStore } from '../stores/network-store';
import {
  useEmailStore, effectiveFolderScope, spansAccounts, accountIdOfRow, rowOwners, permanentDeleteCount,
  searchSkipsTrashAndJunk, isTrashOrJunkRole, SCOPE_EXCEPT_TRASH_JUNK, spannedAccounts,
  type EmailFilters,
} from '../stores/email-store';
import { useSettingsStore, type SwipeAction, type SwipeMode } from '../stores/settings-store';
import { useAccountStore } from '../stores/account-store';
import { useAuthStore } from '../stores/auth-store';
import { usePolicyFeature } from '../stores/policy-store';
import { sameSwipeFolder, swipeActionShown } from '../lib/swipe-actions';
import { useKeywordsStore, currentTagsLogin, type KeywordDef } from '../stores/keywords-store';
import { formatKeyword } from '../lib/keyword-nesting';
import { mergeSharedTags } from '../lib/shared-tags';
import { useBackWhileFocused } from '../lib/use-back-while-focused';
import { inboxBackTarget, listBackStep } from '../lib/list-back';
import { reportFailure } from '../lib/report-failure';
import { createDepartures } from '../lib/departures';
import { ROW_PRESS_DELAY_MS } from '../components/swipe-gesture';
import { usePullRefresh } from '../lib/pull-refresh';
import { refreshWithSession } from '../lib/session-recovery';
import { useLayout } from '../lib/use-layout';
import { useLocaleStore } from '../stores/locale-store';
import { useSearchHistoryStore } from '../stores/search-history-store';
import { useContactsStore } from '../stores/contacts-store';
import { useOutboxStore } from '../stores/outbox-store';
import { toast } from '../stores/toast-store';
import { getContactDisplayName } from '../lib/contact-utils';
import { listAddressLabel, rowShowsRecipient } from '../lib/list-sender';
import { useOwnDomainAddress } from '../lib/use-own-domain-address';
import { formatListDate } from '../lib/date-format';
import { singleLine, subjectLine } from '../lib/single-line';
import { cleanPreview } from '../lib/preview-text';
import { SearchSnippetText } from '../components/email/SearchSnippetText';
import {
  findTrashMailbox, findArchiveMailbox, findJunkMailbox, mailboxesForSiblingOf, ownMailboxes, mailboxesOfAccount,
} from '../lib/mailbox-tree';
import { localizeMailboxName } from '../lib/mailbox-label';
import {
  collapseThreads, groupByThread, expandThreadSelection, getThreadTagIds, threadKeyOf, accountScopedId, rowKeyOf,
} from '../lib/thread-utils';
import { confirmPermanentDelete } from '../lib/delete-confirm';
import { confirmMailRemoval } from '../lib/mail-removal-confirm';
import { listFolder, rowMessages, selectionMessages, starToggleTarget, type RowAction } from '../lib/conversation-row';
import { patchUnloadedThreadMembers } from '../lib/complete-thread-selection';
import { stayInLogin } from '../lib/login-guard';
import { emptyFolderPrompt } from '../lib/empty-folder-text';
import { moveSheetCurrentId } from '../lib/move-targets';
import { askedInView } from '../lib/asked-in-view';
import { listViewKey } from '../lib/list-view-key';
import { dayStart, localDay } from '../lib/calendar-day';
import { searchScopeFolders } from '../lib/search-scope-folders';
import {
  SIZE_PRESETS_MB, sizeFilterBytes, sizePresetOf, sizeChipLabel, filterButtonLabel, keepCustomSize, filterSheetFrame,
} from '../lib/search-utils';
import { useKeyboardObstruction } from '../lib/use-keyboard-obstruction';
import { draftContextFromEmail, isDraftEmail } from '../lib/draft-context';
import { getFullEmail, emptyMailbox as apiEmptyMailbox } from '../api/email';
import { assertSignedIn, signedInLogin } from '../api/signed-in-login';
import { jmapClient } from '../api/jmap-client';
import type { RootStackParamList } from '../navigation/types';
import { usePendingMailSearch } from '../navigation/pending-mail-search';
import { listSenderMatches, mergePersonSuggestions } from '../lib/search-suggestions';
import { loadTrashOrigins, restoreTargetForAll } from '../lib/trash-origin';
import { folderLinkGivesWay, usePendingMailFolder } from '../navigation/pending-mail-folder';
import { usePendingMailMessage } from '../navigation/pending-mail-message';
import { resolveFolderRef } from '../lib/folder-ref';
import type { Attachment, Email } from '../api/types';
import { createFrameMonitor, logModuleTimes, perfOnce, perfStart } from '../lib/perf-marks';
import { MODAL_ORIENTATIONS } from '../lib/modal-orientations';
import { searchEverythingPlacement } from '../lib/search-everything-entry';
import { fitToolbarActions } from '../lib/selection-toolbar';
import { setPromptListColumn } from '../lib/push-prompt-frame';
import { OrgAnnouncementBanner } from '../components/OrgAnnouncementBanner';
import { RefusedAccountPrompt } from '../components/RefusedAccountPrompt';
import { useRefusedActiveAccount } from '../lib/refused-accounts';
import { useHeaderBesideWindowControls, useHeaderLeading, useInsetsBelowWindowControls } from '../lib/window-controls';

// The server refuses keywords per message (a read-only shared folder;
// Stalwart 1.0: over 128 bytes, or more than 100 on one message), and the
// rows keep what they had. Say so rather than leaving the promise to drop it.
function reportKeywordFailure(title: string, err: unknown): void {
  console.warn('[email-list]', title, err);
  toast.error(title, err instanceof Error ? err.message : undefined);
}

// Sent/Drafts rows name the recipient, not "me" (webmail 1.4.12). A bare
// address on one of the user's own IDN domains reads as written (#1100).
function getCounterpart(
  email: Email,
  showRecipient: boolean,
  unknownLabel: string,
  formatAddress: (address: string) => string,
): { name: string; email?: string } {
  if (showRecipient) {
    const to = email.to?.[0] ?? email.cc?.[0] ?? email.bcc?.[0];
    if (to) return { name: listAddressLabel(to, formatAddress, unknownLabel), email: to.email };
  }
  const from = email.from?.[0];
  return { name: listAddressLabel(from, formatAddress, unknownLabel), email: from?.email };
}

function isUnread(email: Email): boolean {
  return !email.keywords?.$seen;
}

function isStarred(email: Email): boolean {
  return !!email.keywords?.$flagged;
}

function isPinned(email: Email): boolean {
  return !!email.keywords?.$pinned;
}

// Written out so the string harvest finds every key.
function sortChoiceLabel(key: SortChoiceKey, t: (key: string, fallback?: string) => string): string {
  switch (key) {
    case 'newest': return t('email_list.sort.newest', 'Newest first');
    case 'oldest': return t('email_list.sort.oldest', 'Oldest first');
    case 'unread': return t('email_list.sort.unread', 'Unread first');
    case 'starred': return t('email_list.sort.starred', 'Starred first');
    case 'sender': return t('email_list.sort.sender', 'Sender (A–Z)');
    case 'subject': return t('email_list.sort.subject', 'Subject (A–Z)');
    case 'largest': return t('email_list.sort.largest', 'Largest first');
  }
}

// Height of the sender line when the avatar is hidden (extra-compact density),
// used to anchor the unread dot on that first line.
const UNREAD_DOT_TEXT_LINE = 20;

const EmailRow = React.memo(function EmailRow({
  item,
  threadCount,
  showPreview,
  showRecipient,
  formatAddress,
  tagIds,
  keywordDefs,
  disableAvatarImages,
  answered,
  forwarded,
  onPress,
  onLongPress,
  selected,
  active = false,
  hovered = false,
  selectionMode,
  loadAttachments,
  onOpenAttachment,
}: {
  item: Email;
  threadCount: number;
  showPreview: boolean;
  showRecipient: boolean;
  /** useOwnDomainAddress, read once by the list rather than per row. */
  formatAddress: (address: string) => string;
  /** Comma-joined tag ids of the row (thread union) — a string so memo holds. */
  tagIds: string;
  keywordDefs: KeywordDef[];
  disableAvatarImages: boolean;
  answered: boolean;
  forwarded: boolean;
  onPress: (id: string) => void;
  onLongPress: (id: string) => void;
  selected: boolean;
  /** The row open in the detail pane of a split view. */
  active?: boolean;
  /** A mouse pointer is over the row. */
  hovered?: boolean;
  selectionMode: boolean;
  loadAttachments?: LoadListAttachments;
  onOpenAttachment?: (email: Email, attachment: Attachment) => void;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const dyn = useTypography();
  const density = useDensity();
  // Read the date-rendering prefs here so each row re-renders when they change.
  const dateFormat = useSettingsStore((s) => s.dateFormat);
  const dateLocale = useSettingsStore((s) => s.dateLocale);
  const timeFormat = useSettingsStore((s) => s.timeFormat);
  const locale = useLocaleStore((s) => s.locale);
  const tr = useLocaleStore((s) => s.t);
  const { name: senderName, email: senderEmail } = getCounterpart(
    item,
    showRecipient,
    tr('email_viewer.unknown_sender', 'Unknown'),
    formatAddress,
  );
  const unread = isUnread(item);
  const starred = isStarred(item);
  const pinned = isPinned(item);
  // A nested tag is named by its path, "Work/Clients" (webmail tag badge).
  const nestedTags = useKeywordsStore((s) => s.nested);
  const tags = React.useMemo(() => {
    if (!tagIds) return [];
    return tagIds.split(' ').map((id) => {
      const def = keywordDefs.find((k) => k.id === id);
      return def
        ? { id, label: formatKeyword(id, keywordDefs, nestedTags), dot: c.tags[def.color]?.dot ?? c.textMuted, text: c.tags[def.color]?.text ?? c.textSecondary, bg: c.tags[def.color]?.bg ?? c.muted }
        // A tag no local definition explains (set by another client): grey,
        // with the raw id so it is at least visible and removable.
        : { id, label: formatKeyword(id, keywordDefs, nestedTags), dot: c.tags.gray.dot, text: c.tags.gray.text, bg: c.tags.gray.bg };
    });
  }, [tagIds, keywordDefs, nestedTags, c]);

  // The row's key (`rowKeyOf`): ids repeat across the accounts of a list
  // spanning accounts (#1082).
  const key = rowKeyOf(item);
  const handlePress = React.useCallback(() => onPress(key), [onPress, key]);
  const handleLongPress = React.useCallback(() => onLongPress(key), [onLongPress, key]);
  const verificationCode = useListVerificationCode(item);
  // The row's parts, loaded once it is on screen: the chips show them and
  // the paperclip goes when they are only inline images.
  const attachments = useListAttachments(item, onOpenAttachment ? loadAttachments : undefined);
  // Sent and Drafts rows show the recipient: the check says nothing about them.
  const senderWarning = useSenderWarning(showRecipient ? undefined : item);
  // The sender's BIMI logo, for a message that passed DMARC for its From
  // domain or was handed in on the same server from one of the organisation's.
  const internalDomains = useInternalMailDomains();
  const activeAccountId = useAuthStore((s) => s.activeAccountId);
  const brandDomain = React.useMemo(
    () => (showRecipient ? undefined : brandIndicatorDomain(item, internalDomains, activeAccountId)),
    [showRecipient, item, internalDomains, activeAccountId],
  );

  return (
    <Pressable
      style={({ pressed }) => [
        styles.emailRow,
        { paddingVertical: density.rowPaddingVertical, gap: density.rowGap },
        unread && styles.emailRowUnread,
        hovered && styles.emailRowHovered,
        pressed && styles.emailRowPressed,
        active && styles.emailRowActive,
        selected && styles.emailRowSelected,
      ]}
      onPress={handlePress}
      onLongPress={handleLongPress}
      delayLongPress={300}
      unstable_pressDelay={ROW_PRESS_DELAY_MS}
      testID="email-row"
    >
      {unread && (
        <View
          style={[
            styles.unreadDot,
            { top: density.rowPaddingVertical + (density.showAvatar ? componentSizes.avatarMd : UNREAD_DOT_TEXT_LINE) / 2 - 4 },
          ]}
        />
      )}
      {selectionMode && !density.showAvatar && (
        <View style={styles.rowCheckboxWrap}>
          {selected ? (
            <SquareCheck size={16} color={c.primary} />
          ) : (
            <Square size={16} color={c.textMuted} />
          )}
        </View>
      )}
      {density.showAvatar && (
        // A tap on the avatar picks the row and starts selection mode, like
        // a long press (#91).
        <Pressable
          onPress={handleLongPress}
          hitSlop={4}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: selected }}
          accessibilityLabel={tr('email_list.batch_actions.select_row', 'Select {sender}: {subject}', {
            sender: senderName,
            subject: subjectLine(item.subject) || tr('email_viewer.no_subject', '(No Subject)'),
          })}
          testID="email-row-avatar"
        >
          {selected ? (
            <View style={styles.selectedAvatarCircle}>
              <Check size={20} color={c.primaryForeground} strokeWidth={2.5} />
            </View>
          ) : (
            <SenderAvatar
              name={senderName}
              email={senderEmail}
              size={componentSizes.avatarMd}
              disableImages={disableAvatarImages}
              senderWarning={senderWarning}
              brandDomain={brandDomain}
            />
          )}
        </Pressable>
      )}
      {!density.showAvatar && !selectionMode && (
        // Extra compact has no avatar: the row's left edge picks it instead.
        <Pressable
          onPress={handleLongPress}
          style={styles.selectGutter}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: selected }}
          accessibilityLabel={tr('email_list.batch_actions.select_row', 'Select {sender}: {subject}', {
            sender: senderName,
            subject: subjectLine(item.subject) || tr('email_viewer.no_subject', '(No Subject)'),
          })}
          testID="email-row-select-gutter"
        />
      )}

      {/* Content */}
      <View style={styles.emailContent}>
        {/* Row 1: Sender + indicators + time */}
        <View style={styles.emailHeaderRow}>
          <View style={styles.senderRow}>
            <Text style={[styles.emailFrom, dyn.bodyMedium, unread && styles.textUnread]} numberOfLines={1}>
              {senderName}
            </Text>
            {pinned && (
              <Pin size={componentSizes.statusIcon} color={c.primary} fill={c.primary} />
            )}
            {starred && (
              <Star size={componentSizes.statusIcon} color={c.starred} fill={c.starred} />
            )}
            {answered && (
              <Reply size={componentSizes.statusIcon} color={c.textMuted} />
            )}
            {forwarded && (
              <Forward size={componentSizes.statusIcon} color={c.textMuted} />
            )}
            {showsPaperclip(item.hasAttachment, attachments) && (
              <Paperclip size={componentSizes.statusIcon} color={c.textMuted} />
            )}
          </View>
          <View style={styles.timeAndTag}>
            {threadCount > 1 && (
              <View style={styles.threadBadge}>
                <Text style={styles.threadBadgeText}>{threadCount}</Text>
              </View>
            )}
            <Text style={[styles.emailDate, dyn.caption]}>{formatListDate(item.receivedAt, { dateFormat, dateLocale, timeFormat, locale, t: tr })}</Text>
          </View>
        </View>

        {/* Row 2: Subject + tag pills */}
        <View style={styles.subjectRow}>
          {/* A search hit shows the server's excerpt with the matched terms marked. */}
          <Text style={[styles.emailSubject, dyn.body, unread && styles.textBold]} numberOfLines={1}>
            {item.searchSnippet?.subject
              ? <SearchSnippetText snippet={item.searchSnippet.subject} />
              : subjectLine(item.subject) || tr('email_viewer.no_subject', '(No Subject)')}
          </Text>
          {tags.slice(0, 3).map((tag) => (
            <View key={tag.id} style={[styles.tagPill, { backgroundColor: tag.bg }]}>
              <View style={[styles.tagDot, { backgroundColor: tag.dot }]} />
              <Text style={[styles.tagText, { color: tag.text }]} numberOfLines={1}>{tag.label}</Text>
            </View>
          ))}
          {tags.length > 3 && (
            <Text style={[styles.tagText, { color: c.textMuted }]}>+{tags.length - 3}</Text>
          )}
        </View>

        {/* Row 3: Preview - hidden in compact density modes regardless of toggle */}
        {showPreview && density.showPreview && (
          <Text style={[styles.emailPreview, dyn.body]} numberOfLines={2}>
            {item.searchSnippet?.preview
              ? <SearchSnippetText snippet={item.searchSnippet.preview} />
              : singleLine(cleanPreview(item.preview))}
          </Text>
        )}
        {verificationCode && <VerificationCodeChip code={verificationCode} disabled={selectionMode} inList />}
        {onOpenAttachment && (
          <ListAttachmentChips
            email={item}
            attachments={attachments}
            pending={!!loadAttachments && item.hasAttachment && !item.attachments}
            onOpen={onOpenAttachment}
            disabled={selectionMode}
          />
        )}
      </View>
    </Pressable>
  );
});

// No quick actions while rows are being picked: a click picks the row.
const NO_HOVER_ACTIONS: readonly RowHoverAction[] = [];

// A list row: the swipe wrapper around the email row. Its props are all
// primitives or stable callbacks, so a re-render of the list (the refresh
// flag, a new page, another row's selection) only re-renders the rows whose
// own data changed; the swipe context and callback are built here, per row,
// to keep their identity as well.
const EmailListItem = React.memo(function EmailListItem({
  swipeLeftAction,
  swipeRightAction,
  swipeMode,
  inJunk,
  archiveOpen,
  onSwipe,
  hoverActions,
  appearing,
  ...rowProps
}: Omit<React.ComponentProps<typeof EmailRow>, 'hovered'> & {
  swipeLeftAction: SwipeAction;
  swipeRightAction: SwipeAction;
  swipeMode: SwipeMode;
  inJunk: boolean;
  archiveOpen: boolean;
  onSwipe: (id: string, action: SwipeAction) => void;
  /** Quick actions shown under a mouse pointer; handled like swipes. */
  hoverActions: readonly RowHoverAction[];
  appearing: boolean;
}) {
  const { item } = rowProps;
  const unread = isUnread(item);
  const starred = isStarred(item);
  const pinned = isPinned(item);
  const inArchive = archiveOpen && !item.jmapAccountId;
  const context = React.useMemo(
    () => ({ unread, starred, pinned, inJunk, inArchive }),
    [unread, starred, pinned, inJunk, inArchive],
  );
  const key = rowKeyOf(item);
  const onAction = React.useCallback(
    (action: SwipeAction) => onSwipe(key, action),
    [onSwipe, key],
  );
  return (
    <SwipeableRow
      leftAction={swipeLeftAction}
      rightAction={swipeRightAction}
      mode={swipeMode}
      context={context}
      onAction={onAction}
      appearing={appearing}
    >
      <RowHoverActions actions={hoverActions} unread={unread} starred={starred} onAction={onAction}>
        {(hovered) => <EmailRow {...rowProps} hovered={hovered} />}
      </RowHoverActions>
    </SwipeableRow>
  );
});

/**
 * A text filter that applies once typing pauses (or on Return), like the main
 * search: applying every keystroke ran a server query per character.
 */
function DebouncedFilterInput({
  value,
  onCommit,
  waiting,
  accessibilityLabel,
  ...props
}: Omit<React.ComponentProps<typeof TextInput>, 'value' | 'onChangeText' | 'accessibilityLabel'> & {
  value: string;
  onCommit: (value: string) => void;
  /** Commits of the text still waiting for its pause: closing the sheet runs them. */
  waiting: React.RefObject<Set<() => void>>;
  /** The field's name for screen readers: its label sits beside it as separate Text. */
  accessibilityLabel: string;
}) {
  const [text, setText] = React.useState(value);
  React.useEffect(() => { setText(value); }, [value]);
  const commitRef = React.useRef(onCommit);
  commitRef.current = onCommit;
  React.useEffect(() => {
    if (text === value) return undefined;
    const commits = waiting.current;
    const commit = () => commitRef.current(text);
    const id = setTimeout(commit, 600);
    commits.add(commit);
    return () => {
      clearTimeout(id);
      commits.delete(commit);
    };
  }, [text, value, waiting]);
  return (
    <TextInput
      {...props}
      accessibilityLabel={accessibilityLabel}
      value={text}
      onChangeText={setText}
      returnKeyType="search"
      onSubmitEditing={() => { if (text !== value) onCommit(text); }}
    />
  );
}

function EmailRowSeparator() {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  return <View style={styles.separator} />;
}

// Rows of a list spanning accounts can share an id (#1082).
const emailKeyExtractor = rowKeyOf;

const LOGO_ON_LIGHT = require('../../assets/logos/Bulwark Logo Dark.png');
const LOGO_ON_DARK = require('../../assets/logos/Bulwark Logo White.png');

interface EmailListScreenProps {
  onEmailPress?: (email: Email) => void;
  onComposePress?: () => void;
  /** Row key (`rowKeyOf`) of the message open in a split view's detail pane. */
  activeRowKey?: string | null;
  /** A message opens in a pane beside the list (MailTab decides, by the room it has). */
  split?: boolean;
  /** The folder list is a permanent sidebar: no menu button, no drawer. */
  sidebarDocked?: boolean;
  /** A unified view is shown in this list's place: Back is that view's. */
  covered?: boolean;
}

export default function EmailListScreen({
  onEmailPress,
  onComposePress,
  activeRowKey = null,
  split: isSplit = false,
  sidebarDocked = false,
  covered = false,
}: EmailListScreenProps) {
  const besideControls = useHeaderBesideWindowControls();
  const headerLeading = useHeaderLeading();
  const insetsBelowControls = useInsetsBelowWindowControls();
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  // The navigator's safe-area provider knows the insets on the first render;
  // the native SafeAreaView only learned them a few frames later on Fabric,
  // so the header first drew under the status bar and then jumped down.
  const insets = useSafeAreaInsets();
  const { t } = useLocaleStore();
  const resolvedTheme = useResolvedTheme();
  const windowLayout = useLayout();
  const { shortHeight, widthClass } = windowLayout;
  // In a split view the push prompt floats in this column, not over the
  // reader's quick reply (lib/push-prompt-frame). The prompt goes by the
  // window, so the column is reported on a single pane in a wide window too
  // (reading pane off, #93, or no room for it, #104).
  const isFocused = useIsFocused();
  const rootRef = React.useRef<View>(null);
  const reportListColumn = React.useCallback(() => {
    if (!windowLayout.isSplit || !isFocused) {
      setPromptListColumn(null);
      return;
    }
    rootRef.current?.measureInWindow((x, _y, width) => setPromptListColumn({ x, width }));
  }, [windowLayout.isSplit, isFocused]);
  React.useEffect(() => {
    reportListColumn();
    return () => setPromptListColumn(null);
  }, [reportListColumn]);
  const selectionCountOnly = isSplit || widthClass === 'compact';
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [drawerOpenAccountMenu, setDrawerOpenAccountMenu] = React.useState(false);
  const [headerMoreOpen, setHeaderMoreOpen] = React.useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = React.useState(false);
  const authAccountId = useAuthStore((s) => s.activeAccountId);
  const persistedAccountId = useAccountStore((s) => s.activeAccountId);
  const hasRestoredSession = useAuthStore((s) => s.hasRestoredSession);
  const authLoading = useAuthStore((s) => s.isLoading);
  const activeAccountId = authAccountId ?? persistedAccountId;
  const [emailHydrated, setEmailHydrated] = React.useState(() => useEmailStore.persist.hasHydrated());
  React.useEffect(() => {
    if (emailHydrated) return undefined;
    return useEmailStore.persist.onFinishHydration(() => setEmailHydrated(true));
  }, [emailHydrated]);
  const emails = useEmailStore((s) => s.emails);
  const totalEmails = useEmailStore((s) => s.totalEmails);
  const mailboxes = useEmailStore((s) => s.mailboxes);
  const loading = useEmailStore((s) => s.loading);
  const error = useEmailStore((s) => s.error);
  const currentMailboxId = useEmailStore((s) => s.currentMailboxId);
  const storeSearchQuery = useEmailStore((s) => s.searchQuery);
  const filters = useEmailStore((s) => s.filters);
  // Another account, folder, tag or search starts at the top of its list,
  // not at the offset the last one was scrolled to (webmail #1138).
  const listRef = React.useRef<FlatList<Email>>(null);
  const listAccountId = useEmailStore((s) => s.activeAccountId);
  const viewKey = listViewKey(listAccountId, currentMailboxId, storeSearchQuery, filters);
  React.useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [viewKey]);
  const accountErrors = useEmailStore((s) => s.accountErrors);
  const fetchMailboxes = useEmailStore((s) => s.fetchMailboxes);
  const ensureMailboxes = useEmailStore((s) => s.ensureMailboxes);
  const selectMailbox = useEmailStore((s) => s.selectMailbox);
  const loadMoreEmails = useEmailStore((s) => s.loadMoreEmails);
  const refreshEmails = useEmailStore((s) => s.refreshEmails);
  const importEmails = useEmailStore((s) => s.importEmails);
  const setSearchQuery = useEmailStore((s) => s.setSearchQuery);
  const setFilters = useEmailStore((s) => s.setFilters);
  const clearSearchAndFilters = useEmailStore((s) => s.clearSearchAndFilters);
  const markRead = useEmailStore((s) => s.markRead);
  const markUnread = useEmailStore((s) => s.markUnread);
  const toggleStar = useEmailStore((s) => s.toggleStar);
  const togglePin = useEmailStore((s) => s.togglePin);
  const deleteEmailAction = useEmailStore((s) => s.deleteEmail);
  const moveToMailboxAction = useEmailStore((s) => s.moveToMailbox);
  const archiveEmailAction = useEmailStore((s) => s.archiveEmail);
  const archiveEmailsBatch = useEmailStore((s) => s.archiveEmailsBatch);
  const moveEmailsToMailbox = useEmailStore((s) => s.moveEmailsToMailbox);
  const deleteEmailsBatch = useEmailStore((s) => s.deleteEmailsBatch);
  const setKeywordForEmails = useEmailStore((s) => s.setKeywordForEmails);
  const invalidateListOrder = useEmailStore((s) => s.invalidateListOrder);
  const markSpam = useEmailStore((s) => s.markSpam);
  const unmarkSpam = useEmailStore((s) => s.unmarkSpam);
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();

  const keywordDefs = useKeywordsStore((s) => s.keywords);
  const keywordsHydrated = useKeywordsStore((s) => s.hydrated);
  const hydrateKeywords = useKeywordsStore((s) => s.hydrate);
  React.useEffect(() => { if (!keywordsHydrated) void hydrateKeywords(); }, [keywordsHydrated, hydrateKeywords]);
  const addRecentSearch = useSearchHistoryStore((s) => s.addRecentSearch);
  const recentSearches = useSearchHistoryStore((s) => s.recentSearches);
  const removeRecentSearch = useSearchHistoryStore((s) => s.removeRecentSearch);
  const contacts = useContactsStore((s) => s.contacts);
  // Queued changes the server rejected repeatedly: surfaced with retry/discard
  // instead of being dropped silently.
  const failedOps = useOutboxStore((s) => s.failed);
  const retryFailedOps = useOutboxStore((s) => s.retryFailed);
  const discardFailedOps = useOutboxStore((s) => s.discardFailed);

  // The organisation's Archive gate: a stored Archive swipe does nothing while it is off.
  const archiveEnabled = usePolicyFeature('archiveActionEnabled');
  const swipeLeftAction = swipeActionShown(useSettingsStore((s) => s.swipeLeftAction), archiveEnabled);
  const swipeRightAction = swipeActionShown(useSettingsStore((s) => s.swipeRightAction), archiveEnabled);
  const swipeMode = useSettingsStore((s) => s.swipeMode);
  const showPreview = useSettingsStore((s) => s.showPreview);
  const identities = useSettingsStore((s) => s.identities);
  // Off: no chips and no loading of the rows' parts (webmail #1604).
  const showAttachmentChips = useSettingsStore((s) => s.showAttachmentChips);
  const disableThreading = useSettingsStore((s) => s.disableThreading);
  const sortAscending = useSettingsStore((s) => s.mailSortAscending);
  const showAvatarsInJunk = useSettingsStore((s) => s.showAvatarsInJunk);
  const deleteAction = useSettingsStore((s) => s.deleteAction);
  const permanentlyDeleteJunk = useSettingsStore((s) => s.permanentlyDeleteJunk);
  const networkOnline = useNetworkStore((s) => s.online);

  const currentMailbox = React.useMemo(
    () => mailboxes.find((m) => m.id === currentMailboxId),
    [mailboxes, currentMailboxId],
  );
  const currentRole = currentMailbox?.role ?? null;
  // The server refused this account: its cached mail stays hidden until a new sign-in.
  const refusedAccountId = useRefusedActiveAccount();
  // The Sort menu of the header (webmail e3f1ccce7): the order presets of
  // Settings > Layout, one tap away.
  const [sortMenuOpen, setSortMenuOpen] = React.useState(false);
  const messageListOrder = useSettingsStore((s) => s.messageListOrder);
  const messageListOrderScope = useSettingsStore((s) => s.messageListOrderScope);
  const currentSortChoice = sortChoiceFor(
    orderForMailbox(sanitizeSortLevels(messageListOrder), messageListOrderScope, currentRole),
    sortAscending,
  );
  // The JMAP account behind the open folder (undefined = the user's own).
  const currentOwnerAccountId = currentMailbox?.isShared ? currentMailbox.accountId : undefined;

  // A group account's messages carry its shared tags (#1310): read them for
  // every shared account in the sidebar, and name a row's tags by the
  // account it lives in.
  const sharedTags = useKeywordsStore((s) => s.sharedTags);
  const loadSharedTags = useKeywordsStore((s) => s.loadSharedTags);
  React.useEffect(() => {
    for (const accountId of spannedAccounts(mailboxes)) if (accountId) void loadSharedTags(accountId);
  }, [mailboxes, loadSharedTags]);
  const keywordDefsByAccount = React.useMemo(() => {
    const login = currentTagsLogin();
    const out = new Map<string, KeywordDef[]>();
    for (const [accountId, entry] of Object.entries(sharedTags)) {
      if (entry.login === login) out.set(accountId, mergeSharedTags(entry.tags, keywordDefs));
    }
    return out;
  }, [sharedTags, keywordDefs]);
  const folderKeywordDefs = (currentOwnerAccountId && keywordDefsByAccount.get(currentOwnerAccountId)) || keywordDefs;
  const inJunk = currentRole === 'junk' || currentRole === 'spam';
  // A search started in Sent runs over every folder: each row names its
  // recipient only when it is in Sent or Drafts itself.
  // "Search in" (#1485), subscribed so the rows and chips follow a change.
  const searchDefaultScope = useSettingsStore((s) => s.searchDefaultScope);
  const rowScope = effectiveFolderScope(storeSearchQuery, filters, currentRole, searchDefaultScope);
  const showRecipientFor = React.useCallback(
    (item: Email) => rowShowsRecipient(
      item.mailboxIds,
      rowScope === 'current' ? [] : mailboxesOfAccount(mailboxes, accountIdOfRow(item)),
      currentRole,
      rowScope,
    ),
    [rowScope, mailboxes, currentRole],
  );
  const formatAddress = useOwnDomainAddress();

  // When threading is on, collapse same-thread emails so the list shows the
  // newest message per thread with a count badge (pinned threads first).
  // Disabling threading falls back to the flat list (every message is its
  // own row).
  const [departureTick, bumpDepartures] = React.useReducer((n: number) => n + 1, 0);
  const departures = React.useMemo(() => createDepartures(bumpDepartures), []);
  const lastRestored = useEmailStore((s) => s.lastRestored);
  const visibleEmails = React.useMemo(
    () => departures.visible(collapseThreads(emails, disableThreading), rowKeyOf),
    [emails, disableThreading, departures, departureTick],
  );
  const isAppearing = React.useCallback(
    (key: string) => departures.returned(key)
      || (lastRestored != null && lastRestored.keys.includes(key) && Date.now() - lastRestored.at < 2000),
    [departures, departureTick, lastRestored],
  );
  const rowHoverListProps = useRowHoverList(visibleEmails);
  // Performance harness (off unless launched with -perfMarks YES).
  const scrollMonitor = React.useMemo(() => createFrameMonitor('list-scroll'), []);
  React.useEffect(() => { perfOnce('list-mounted'); }, []);
  React.useEffect(() => {
    if (visibleEmails.length > 0) {
      requestAnimationFrame(() => {
        perfOnce('inbox-rendered', { rows: visibleEmails.length });
        logModuleTimes();
      });
    }
  }, [visibleEmails.length]);
  const threadGroups = React.useMemo(
    () => groupByThread(emails, disableThreading),
    [emails, disableThreading],
  );

  // Real conversation sizes from Thread/get (a thread's other messages may
  // live in other folders), fetched by the store together with each list
  // page; the loaded-page count is the fallback until they land and for
  // messages whose thread the server no longer knows.
  const serverThreadCounts = useEmailStore((s) => s.threadCounts);

  const threadCountFor = React.useCallback((e: Email): number => {
    if (disableThreading) return 1;
    const local = threadGroups.get(threadKeyOf(e, false))?.length ?? 1;
    const server = e.threadId ? serverThreadCounts[accountScopedId(e, e.threadId)] : undefined;
    return Math.max(local, server ?? 1);
  }, [disableThreading, threadGroups, serverThreadCounts]);

  // Tags per row: the union of every loaded message of the thread (the row
  // stands in for all of them), joined so the memoized row keeps its identity:
  // by a space, which a keyword can't hold, as it can a comma.
  const rowTagIds = React.useMemo(() => {
    const out = new Map<string, string>();
    for (const [key, list] of threadGroups) out.set(key, getThreadTagIds(list).join(' '));
    return out;
  }, [threadGroups]);
  const rowFlags = React.useMemo(() => {
    const out = new Map<string, { answered: boolean; forwarded: boolean }>();
    for (const [key, list] of threadGroups) {
      out.set(key, {
        answered: list.some((e) => !!e.keywords?.$answered),
        forwarded: list.some((e) => !!e.keywords?.$forwarded),
      });
    }
    return out;
  }, [threadGroups]);

  // Role folders must come from the account the open folder belongs to: a
  // shared (group account) message can only be filed into that account's
  // Archive/Trash/Junk, never the user's own.
  const scopedMailboxes = React.useMemo(
    () => mailboxesForSiblingOf(mailboxes, currentMailboxId),
    [mailboxes, currentMailboxId],
  );
  const { loadAttachments, openAttachment, openerRef: attachmentOpenerRef } = useListRowAttachments();
  const archiveMailboxId = React.useMemo(
    () => findArchiveMailbox(scopedMailboxes)?.id ?? null,
    [scopedMailboxes],
  );
  const inboxMailboxId = React.useMemo(
    () => scopedMailboxes.find((m) => m.role === 'inbox')?.id ?? null,
    [scopedMailboxes],
  );
  const archiveOpen = archiveMailboxId != null && currentMailboxId === archiveMailboxId && inboxMailboxId != null
    && (rowScope === 'current' || rowScope === archiveMailboxId);
  // As the Archive swipe: without an Archive folder the store makes one (#1176).
  const hoverActions = React.useMemo(
    () => rowHoverActions(archiveEnabled && currentMailboxId !== archiveMailboxId),
    [archiveEnabled, archiveMailboxId, currentMailboxId],
  );
  const trashMailboxId = React.useMemo(
    () => findTrashMailbox(scopedMailboxes)?.id ?? null,
    [scopedMailboxes],
  );
  const junkMailboxId = React.useMemo(
    () => findJunkMailbox(scopedMailboxes)?.id ?? null,
    [scopedMailboxes],
  );

  // Import .eml / .zip files into the current mailbox (falls back to Inbox).
  const [importing, setImporting] = React.useState(false);
  const handleImport = React.useCallback(async () => {
    const targetMailboxId =
      currentMailboxId ?? ownMailboxes(mailboxes).find((m) => m.role === 'inbox')?.id ?? null;
    if (!targetMailboxId || importing) return;
    let result: DocumentPicker.DocumentPickerResult;
    try {
      result = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
        type: [
          'message/rfc822',
          'application/zip',
          'application/x-zip-compressed',
          'application/octet-stream',
        ],
      });
    } catch {
      return; // picker dismissed / unavailable
    }
    if (result.canceled) return;
    if (result.assets.length === 0) return;
    setImporting(true);
    try {
      const files = result.assets.map((a) => ({
        uri: a.uri,
        name: a.name,
        mimeType: a.mimeType,
      }));
      const { imported, failed } = await importEmails(files, targetMailboxId);
      Alert.alert(
        t('email_list.import.title', 'Import'),
        failed > 0
          ? t('email_list.import.partial', '{imported} imported, {failed} failed.', { imported, failed })
          : imported === 0
            ? t('email_list.import.none', 'No messages were imported.')
            : t('email_list.import.success', '{count, plural, one {# message imported.} other {# messages imported.}}', { count: imported }),
      );
    } catch (err) {
      // A failed import used to end without a word.
      Alert.alert(
        t('email_list.import.title', 'Import'),
        err instanceof Error ? err.message : t('email_list.import.none', 'No messages were imported.'),
      );
    } finally {
      setImporting(false);
    }
  }, [currentMailboxId, mailboxes, importEmails, importing]);

  // Move-to-folder picker triggered by the swipe action.
  const [pendingMoveId, setPendingMoveId] = React.useState<string | null>(null);
  // Batch (multi-select) sheets.
  const [batchMoveOpen, setBatchMoveOpen] = React.useState(false);
  const [tagSheetOpen, setTagSheetOpen] = React.useState(false);
  // The selection toolbar's width and its "More" menu (see fitToolbarActions).
  const [selectionBarWidth, setSelectionBarWidth] = React.useState<number | null>(null);
  const [selectionMoreOpen, setSelectionMoreOpen] = React.useState(false);
  // The sheet's changes share one Undo, shown once it closes.
  const tagUndoGroup = useTagUndoGroup(tagSheetOpen);

  // Selection state
  const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set());
  const selectionMode = selectedIds.size > 0;
  const selectedLabel = t('email_list.batch_actions.selected_messages', '{count, plural, one {1 email} other {# emails}} selected', { count: selectedIds.size });
  const allSelected =
    visibleEmails.length > 0 && visibleEmails.every((e) => selectedIds.has(rowKeyOf(e)));
  const selectAll = selectAllA11y(allSelected, selectedIds.size, t);

  // Refs so row press handlers stay referentially stable across renders.
  // FlatList rows then skip re-render when the parent re-renders for unrelated
  // reasons (e.g. opening the filter modal).
  const onEmailPressRef = React.useRef(onEmailPress);
  React.useEffect(() => { onEmailPressRef.current = onEmailPress; }, [onEmailPress]);
  const selectionModeRef = React.useRef(selectionMode);
  React.useEffect(() => { selectionModeRef.current = selectionMode; }, [selectionMode]);
  const emailsRef = React.useRef(emails);
  React.useLayoutEffect(() => { emailsRef.current = emails; }, [emails]);

  const toggleSelect = React.useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // A draft opens in the composer, not the read-only viewer (webmail
  // `handleEditDraft`). Needs the full message for its body and attachments.
  const [openingDraftId, setOpeningDraftId] = React.useState<string | null>(null);
  const openDraft = React.useCallback(async (email: Email) => {
    if (openingDraftId) return;
    setOpeningDraftId(email.id);
    try {
      const owner = accountIdOfRow(email);
      const full = await getFullEmail(email.id, owner);
      navigation.navigate('Compose', { draft: draftContextFromEmail(full, owner) });
    } catch (err) {
      Alert.alert(
        t('email_list.error', 'Error'),
        err instanceof Error ? err.message : t('email_list.open_draft_failed', 'Could not open the draft.'),
      );
    } finally {
      setOpeningDraftId(null);
    }
  }, [openingDraftId, navigation, t]);
  const openDraftRef = React.useRef(openDraft);
  React.useEffect(() => { openDraftRef.current = openDraft; }, [openDraft]);
  const currentRoleRef = React.useRef(currentRole);
  React.useEffect(() => { currentRoleRef.current = currentRole; }, [currentRole]);

  const handleRowPress = React.useCallback((id: string) => {
    if (selectionModeRef.current) {
      toggleSelect(id);
    } else {
      const email = emailsRef.current.find((e) => rowKeyOf(e) === id);
      if (!email) return;
      if (isDraftEmail(email, currentRoleRef.current)) void openDraftRef.current(email);
      else {
        perfStart('open-message');
        onEmailPressRef.current?.(email);
      }
    }
  }, [toggleSelect]);

  // Every loaded message of the row's thread: swipe/batch actions on a
  // collapsed conversation act on all of them, not just the representative.
  const rowWhere = React.useMemo(() => {
    const sentIds = new Set(mailboxes.filter((m) => m.role === 'sent').map((m) => m.originalId ?? m.id));
    const draftIds = new Set(mailboxes.filter((m) => m.role === 'drafts').map((m) => m.originalId ?? m.id));
    return {
      folderRole: listFolder(rowScope, currentMailboxId, mailboxes)?.role ?? null,
      inSent: (e: Email) => Object.keys(e.mailboxIds ?? {}).some((id) => e.mailboxIds[id] && sentIds.has(id)),
      inDrafts: (e: Email) => Object.keys(e.mailboxIds ?? {}).some((id) => e.mailboxIds[id] && draftIds.has(id)),
      inJunk: (e: Email) => mailboxesOfAccount(mailboxes, accountIdOfRow(e))
        .some((m) => (m.role === 'junk' || m.role === 'spam') && !!e.mailboxIds?.[m.originalId ?? m.id]),
    };
  }, [mailboxes, rowScope, currentMailboxId]);
  const rowWhereRef = React.useRef(rowWhere);
  React.useLayoutEffect(() => { rowWhereRef.current = rowWhere; }, [rowWhere]);
  const idsForRow = React.useCallback(
    (id: string, action?: RowAction) => {
      const keys = expandThreadSelection([id], emailsRef.current, disableThreading);
      if (!action) return keys;
      const wanted = new Set(keys);
      const members = emailsRef.current.filter((e) => wanted.has(rowKeyOf(e)));
      return rowMessages(members, action, rowWhereRef.current).map(rowKeyOf);
    },
    [disableThreading],
  );
  const sayNothingTaken = React.useCallback((action: RowAction, count: number, members: Email[]) => {
    const onlyDrafts = members.length > 0 && members.every((e) => e.keywords?.$draft === true || rowWhereRef.current.inDrafts(e));
    if (onlyDrafts) {
      toast.info(t('notifications.row_only_drafts', '{count, plural, one {Not changed: this is a draft. Open Drafts to change it.} other {Not changed: these are drafts. Open Drafts to change them.}}', { count }));
    } else if (action === 'spam') {
      toast.info(t('notifications.spam_own_copies', '{count, plural, one {Not reported as spam: you sent this message.} other {Not reported as spam: you sent these messages.}}', { count }));
    } else if (action === 'archive') {
      toast.info(t('notifications.archive_own_copies', '{count, plural, one {Not archived: you sent this message, so it stays in Sent.} other {Not archived: you sent these messages, so they stay in Sent.}}', { count }));
    } else if (action === 'notSpam') {
      toast.info(t('notifications.none_in_spam', 'Not changed: none of these messages is in Spam.'));
    }
  }, [t]);

  const viewStillShown = React.useCallback(() => {
    const now = useEmailStore.getState();
    return listViewKey(now.activeAccountId, now.currentMailboxId, now.searchQuery, now.filters) === viewKey;
  }, [viewKey]);

  // Trash / permanent delete with the confirm the webmail shows before any
  // destroy (Trash folder, "permanent" delete action, junk auto-permanent).
  const deleteIds = React.useCallback(async (ids: string[]) => {
    if (!currentMailboxId) return;
    if (!trashMailboxId) {
      Alert.alert(
        t('email_list.error', 'Error'),
        t('email_list.no_trash_folder', 'Could not find a Trash folder on the server. Please check your mailbox configuration.'),
      );
      return;
    }
    // Partition by each message's own folders (#2175) so mixed search hits
    // only count irreversible destroys in the confirmation prompt.
    const foreverCount = permanentDeleteCount(ids, rowScope === 'current' ? currentMailboxId : null);
    // A switch of accounts leaves the question open.
    const login = signedInLogin();
    const question = foreverCount > 0 ? confirmPermanentDelete(foreverCount, t) : confirmMailRemoval('delete', ids.length, t);
    if (!(await askedInView(question, viewStillShown))) return;
    assertSignedIn(login);
    if (ids.length === 1) await deleteEmailAction(ids[0], trashMailboxId, currentMailboxId);
    else await deleteEmailsBatch(ids, trashMailboxId, currentMailboxId);
  }, [viewStillShown, currentMailboxId, trashMailboxId, rowScope, deleteEmailAction, deleteEmailsBatch, t]);

  const handleSwipeAction = React.useCallback((id: string, action: SwipeAction) => {
    if (action === 'none') return;
    const email = emailsRef.current.find((e) => rowKeyOf(e) === id);
    if (!email || !currentMailboxId) return;
    const leave = (work: Promise<unknown>) => {
      departures.depart(id, work, () => useEmailStore.getState().emails.some((e) => rowKeyOf(e) === id));
      return work;
    };
    switch (action) {
      case 'archive':
        if (archiveOpen && inboxMailboxId && !email.jmapAccountId) {
          const allKeys = idsForRow(id);
          const ids = idsForRow(id, 'archive');
          if (ids.length === 0) {
            sayNothingTaken('archive', allKeys.length, emailsRef.current.filter((e) => allKeys.includes(rowKeyOf(e))));
            break;
          }
          reportFailure(leave(moveEmailsToMailbox(ids, inboxMailboxId)));
        } else if (currentMailboxId !== archiveMailboxId) {
          // Without an Archive folder the store makes one (webmail #1176).
          const allKeys = idsForRow(id);
          const ids = idsForRow(id, 'archive');
          if (ids.length === 0) {
            sayNothingTaken('archive', allKeys.length, emailsRef.current.filter((e) => allKeys.includes(rowKeyOf(e))));
            break;
          }
          reportFailure(leave(askedInView(confirmMailRemoval('archive', ids.length, t), viewStillShown).then((ok) => {
            if (!ok) return undefined;
            return ids.length > 1 ? archiveEmailsBatch(ids) : archiveEmailAction(ids[0]);
          })));
        }
        break;
      case 'delete': {
        const allKeys = idsForRow(id);
        const ids = idsForRow(id, 'delete');
        if (ids.length === 0) {
          sayNothingTaken('delete', allKeys.length, emailsRef.current.filter((e) => allKeys.includes(rowKeyOf(e))));
          break;
        }
        reportFailure(leave(deleteIds(ids)));
        break;
      }
      case 'spam':
        // Your own outgoing mail is never spam (webmail hides the action in
        // Sent/Drafts); inside Junk the same swipe means "not spam".
        if (currentRole === 'sent' || currentRole === 'drafts') break;
        if (inJunk) {
          const allKeys = idsForRow(id);
          const ids = idsForRow(id, 'notSpam');
          if (ids.length === 0) {
            sayNothingTaken('notSpam', allKeys.length, emailsRef.current.filter((e) => allKeys.includes(rowKeyOf(e))));
            break;
          }
          reportFailure(leave(unmarkSpam(ids)));
        } else if (junkMailboxId) {
          const allKeys = idsForRow(id);
          const ids = idsForRow(id, 'spam');
          if (ids.length === 0) {
            sayNothingTaken('spam', allKeys.length, emailsRef.current.filter((e) => allKeys.includes(rowKeyOf(e))));
            break;
          }
          reportFailure(leave(markSpam(ids)));
        } else {
          Alert.alert(
            t('email_list.error', 'Error'),
            t('email_list.no_junk_folder', 'Could not find a Spam/Junk folder on the server.'),
          );
        }
        break;
      case 'read': {
        const ids = idsForRow(id, 'read');
        const nextSeen = isUnread(email);
        if (ids.length > 1) reportFailure(setKeywordForEmails(ids, '$seen', nextSeen));
        else if (nextSeen) reportFailure(markRead(id));
        else reportFailure(markUnread(id));
        void patchUnloadedThreadMembers([email], emailsRef.current, serverThreadCounts, disableThreading, ids, { $seen: nextSeen ? true : null }, stayInLogin(jmapClient), rowOwners()).catch(() => undefined);
        break;
      }
      case 'star': {
        const ids = idsForRow(id, 'star');
        const wanted = new Set(ids);
        const members = emailsRef.current.filter((e) => wanted.has(rowKeyOf(e)));
        const nextStarred = ids.length > 1 ? starToggleTarget(members) : !isStarred(email);
        if (ids.length > 1) reportFailure(setKeywordForEmails(ids, '$flagged', nextStarred));
        else reportFailure(toggleStar(id, nextStarred));
        void patchUnloadedThreadMembers([email], emailsRef.current, serverThreadCounts, disableThreading, ids, { $flagged: nextStarred ? true : null }, stayInLogin(jmapClient), rowOwners()).catch(() => undefined);
        break;
      }
      case 'pin': {
        const ids = idsForRow(id, 'pin');
        const nextPinned = !isPinned(email);
        if (ids.length > 1) reportFailure(setKeywordForEmails(ids, '$pinned', nextPinned));
        else reportFailure(togglePin(id, nextPinned));
        void patchUnloadedThreadMembers([email], emailsRef.current, serverThreadCounts, disableThreading, ids, { $pinned: nextPinned ? true : null }, stayInLogin(jmapClient), rowOwners()).catch(() => undefined);
        break;
      }
      case 'move':
        setPendingMoveId(id);
        break;
    }
  }, [
    currentMailboxId, archiveMailboxId, archiveOpen, inboxMailboxId, junkMailboxId, currentRole, inJunk,
    archiveEmailAction, archiveEmailsBatch, moveEmailsToMailbox, deleteIds, viewStillShown, markSpam, unmarkSpam, idsForRow,
    sayNothingTaken, setKeywordForEmails, markRead, markUnread, toggleStar, togglePin, t, departures,
    serverThreadCounts, disableThreading,
  ]);

  // Rows keep one swipe callback for their whole life. It reads the current
  // handler, so a rebuilt handler (say, once the folder ids load) neither
  // goes stale in a row nor re-renders every row.
  const handleSwipeActionRef = React.useRef(handleSwipeAction);
  React.useLayoutEffect(() => { handleSwipeActionRef.current = handleSwipeAction; }, [handleSwipeAction]);
  const handleRowSwipe = React.useCallback(
    (id: string, action: SwipeAction) => {
      if (!sameSwipeFolder(useEmailStore.getState(), listAccountId, currentMailboxId)) {
        if (action !== 'none') toast.info(t('notifications.view_moved', 'Not changed: another folder was opened in the meantime.'));
        return;
      }
      handleSwipeActionRef.current(id, action);
    },
    [listAccountId, currentMailboxId, t],
  );

  const renderEmailRow = React.useCallback(
    ({ item }: { item: Email }) => {
      const key = threadKeyOf(item, disableThreading);
      const flags = rowFlags.get(key);
      return (
        <EmailListItem
          key={JSON.stringify([listAccountId, currentMailboxId, rowKeyOf(item)])}
          swipeLeftAction={selectionMode ? 'none' : swipeLeftAction}
          swipeRightAction={selectionMode ? 'none' : swipeRightAction}
          swipeMode={swipeMode}
          inJunk={inJunk}
          archiveOpen={archiveOpen}
          onSwipe={handleRowSwipe}
          appearing={isAppearing(rowKeyOf(item))}
          hoverActions={selectionMode ? NO_HOVER_ACTIONS : hoverActions}
          item={item}
          threadCount={threadCountFor(item)}
          showPreview={showPreview}
          showRecipient={showRecipientFor(item)}
          formatAddress={formatAddress}
          tagIds={rowTagIds.get(key) ?? ''}
          keywordDefs={(item.jmapAccountId && keywordDefsByAccount.get(item.jmapAccountId)) || folderKeywordDefs}
          disableAvatarImages={inJunk && !showAvatarsInJunk}
          answered={flags?.answered ?? false}
          forwarded={flags?.forwarded ?? false}
          selected={selectedIds.has(rowKeyOf(item))}
          active={activeRowKey === rowKeyOf(item)}
          selectionMode={selectionMode}
          onPress={handleRowPress}
          onLongPress={toggleSelect}
          loadAttachments={showAttachmentChips ? loadAttachments : undefined}
          onOpenAttachment={showAttachmentChips ? openAttachment : undefined}
        />
      );
    },
    [
      selectedIds, activeRowKey, selectionMode, handleRowPress, toggleSelect, swipeLeftAction, swipeRightAction,
      listAccountId, currentMailboxId, swipeMode, handleRowSwipe, hoverActions, disableThreading, rowFlags, rowTagIds, threadCountFor,
      showPreview, showRecipientFor, formatAddress, keywordDefsByAccount, folderKeywordDefs, inJunk, showAvatarsInJunk,
      loadAttachments, openAttachment, showAttachmentChips, isAppearing, archiveOpen,
    ],
  );
  const handleEndReached = React.useCallback(() => { void loadMoreEmails(); }, [loadMoreEmails]);
  // A pull also brings a session that failed to come up back (#172).
  const pullRefresh = usePullRefresh(() => refreshWithSession(() => refreshEmails()));

  const clearSelection = React.useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const toggleSelectAllVisible = React.useCallback(() => {
    setSelectedIds((prev) => {
      const allCurrent = visibleEmails.length > 0 && visibleEmails.every((e) => prev.has(rowKeyOf(e)));
      if (allCurrent) return new Set();
      return new Set(visibleEmails.map(rowKeyOf));
    });
  }, [visibleEmails]);

  // A move or tag sheet over the list, for rows of the list below it.
  const sheetOpenRef = React.useRef(false);
  React.useEffect(() => {
    sheetOpenRef.current = batchMoveOpen || tagSheetOpen || pendingMoveId !== null;
  }, [batchMoveOpen, tagSheetOpen, pendingMoveId]);

  // Clear the selection with the list it was made in. The account and the
  // filters count on their own: folder and message ids repeat across the
  // accounts of a server, and a filter can list another account's folder.
  React.useEffect(() => {
    setSelectedIds(new Set());
    setPendingMoveId(null);
    setBatchMoveOpen(false);
    setTagSheetOpen(false);
    if (sheetOpenRef.current) toast.info(t('notifications.view_moved', 'Not changed: another folder was opened in the meantime.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey]);

  // `selectedIds` holds the representative rows' keys (`rowKeyOf`, unique
  // across the accounts of a list spanning accounts); every action expands to
  // all loaded messages of the selected conversations (webmail
  // `toggleThreadSelection`), so "3 selected" conversations never means
  // "3 messages touched".
  const selectedMessageIds = React.useMemo(
    () => expandThreadSelection(selectedIds, emails, disableThreading),
    [selectedIds, emails, disableThreading],
  );
  // The open folder can't be picked in the move sheets only when the rows
  // being moved are all in it: search hits from other folders can move into
  // it (#1452).
  const pendingMoveCurrentId = React.useMemo(() => {
    if (!pendingMoveId) return currentMailboxId;
    const wanted = new Set(expandThreadSelection([pendingMoveId], emails, disableThreading));
    return moveSheetCurrentId(mailboxes, currentMailboxId, emails.filter((e) => wanted.has(rowKeyOf(e))));
  }, [pendingMoveId, emails, disableThreading, mailboxes, currentMailboxId]);
  const selectedEmails = React.useMemo(() => {
    const wanted = new Set(selectedMessageIds);
    return emails.filter((e) => wanted.has(rowKeyOf(e)));
  }, [emails, selectedMessageIds]);
  const allSelectedAreRead = selectedEmails.length > 0 && selectedEmails.every((e) => !isUnread(e));
  // Read and unread mail selected: offer both (webmail e8d8486b8).
  const selectionMixedRead = !allSelectedAreRead && selectedEmails.some((e) => !isUnread(e));
  const handleBulkSetRead = async (read: boolean) => {
    const stay = stayInLogin(jmapClient);
    const owners = rowOwners();
    try {
      await setKeywordForEmails(selectedMessageIds, '$seen', read);
      void patchUnloadedThreadMembers(selectedEmails, emails, serverThreadCounts, disableThreading, selectedMessageIds, { $seen: read ? true : null }, stay, owners).catch(() => undefined);
      clearSelection();
    } catch (err) {
      reportKeywordFailure(t('notifications.error_updating', 'Failed to update email'), err);
    }
  };
  // In Trash: Restore puts the selection back where this device saw it come
  // from, else in the Inbox (lib/trash-origin.ts).
  React.useEffect(() => { void loadTrashOrigins(); }, []);
  // Clear every star when any selected message is starred so unstarring a
  // collapsed conversation clears all its members (#1985).
  const allSelectedAreStarred = selectedEmails.length > 0 && selectedEmails.every((e) => isStarred(e));

  // One Email/set for the whole selection, not a request per message.
  const handleBulkMarkReadToggle = async () => {
    const stay = stayInLogin(jmapClient);
    const owners = rowOwners();
    try {
      const nextRead = !allSelectedAreRead;
      await setKeywordForEmails(selectedMessageIds, '$seen', nextRead);
      void patchUnloadedThreadMembers(selectedEmails, emails, serverThreadCounts, disableThreading, selectedMessageIds, { $seen: nextRead ? true : null }, stay, owners).catch(() => undefined);
      clearSelection();
    } catch (err) {
      reportKeywordFailure(t('notifications.error_updating', 'Failed to update email'), err);
    }
  };

  const handleBulkStar = async () => {
    const stay = stayInLogin(jmapClient);
    const owners = rowOwners();
    try {
      const nextStarred = starToggleTarget(selectedEmails);
      await setKeywordForEmails(selectedMessageIds, '$flagged', nextStarred);
      void patchUnloadedThreadMembers(selectedEmails, emails, serverThreadCounts, disableThreading, selectedMessageIds, { $flagged: nextStarred ? true : null }, stay, owners).catch(() => undefined);
      clearSelection();
    } catch (err) {
      reportKeywordFailure(t('notifications.error_updating', 'Failed to update email'), err);
    }
  };

  const handleBulkDelete = async () => {
    const trash = findTrashMailbox(scopedMailboxes);
    if (!trash || !currentMailboxId) {
      // Said, as the swipe says it, instead of dropping the selection.
      Alert.alert(
        t('email_list.error', 'Error'),
        t('email_list.no_trash_folder', 'Could not find a Trash folder on the server. Please check your mailbox configuration.'),
      );
      return;
    }
    const ids = selectionMessages(selectedEmails, 'delete', rowWhere, disableThreading).map(rowKeyOf);
    if (ids.length === 0) {
      sayNothingTaken('delete', selectedEmails.length, selectedEmails);
      return;
    }
    const foreverCount = permanentDeleteCount(ids, rowScope === 'current' ? currentMailboxId : null);
    // A switch of accounts leaves the question open.
    const login = signedInLogin();
    const question = foreverCount > 0 ? confirmPermanentDelete(foreverCount, t) : confirmMailRemoval('delete', ids.length, t);
    if (!(await askedInView(question, viewStillShown))) return;
    assertSignedIn(login);
    await deleteEmailsBatch(ids, trash.id, currentMailboxId);
    clearSelection();
  };

  const handleBulkArchive = async () => {
    const ids = selectionMessages(selectedEmails, 'archive', rowWhere, disableThreading).map(rowKeyOf);
    if (ids.length === 0) {
      sayNothingTaken('archive', selectedEmails.length, selectedEmails);
      return;
    }
    if (!(await askedInView(confirmMailRemoval('archive', ids.length, t), viewStillShown))) return;
    await archiveEmailsBatch(ids);
    clearSelection();
  };

  const handleBulkSpam = async () => {
    const action: RowAction = inJunk ? 'notSpam' : 'spam';
    const ids = selectionMessages(selectedEmails, action, rowWhere, disableThreading).map(rowKeyOf);
    if (ids.length === 0) {
      sayNothingTaken(action, selectedEmails.length, selectedEmails);
      return;
    }
    if (inJunk) await unmarkSpam(ids);
    else await markSpam(ids);
    clearSelection();
  };

  const canArchiveSelection =
    archiveEnabled && currentMailboxId !== archiveMailboxId;
  const canSpamSelection =
    currentRole !== 'sent' && currentRole !== 'drafts' && (inJunk || junkMailboxId != null);

  const handleBatchMovePick = (toId: string) => {
    const ids = selectionMessages(selectedEmails, 'move', rowWhere, disableThreading).map(rowKeyOf);
    setBatchMoveOpen(false);
    if (ids.length === 0) {
      sayNothingTaken('move', selectedEmails.length, selectedEmails);
      return;
    }
    clearSelection();
    reportFailure(moveEmailsToMailbox(ids, toId));
  };

  const handleBatchTagToggle = (token: string, on: boolean) => {
    setKeywordForEmails(selectedMessageIds, token, on, undefined, { undoGroup: tagUndoGroup }).catch((err) =>
      reportKeywordFailure(t('notifications.tag_failed', 'Tagging failed'), err));
    void patchUnloadedThreadMembers(selectedEmails, emails, serverThreadCounts, disableThreading, selectedMessageIds, { [token]: on ? true : null }, stayInLogin(jmapClient), rowOwners()).catch(() => undefined);
  };

  // Local input state for uninterrupted typing. The search runs on submit,
  // or after a 600 ms pause once at least two characters are typed. The text
  // goes out as typed and the server matches whole words, so a half-typed
  // word finds nothing until it is complete (a typed `*` makes it a prefix on
  // Stalwart 1.0).
  const [searchInput, setSearchInput] = React.useState(storeSearchQuery);
  const [searchFocused, setSearchFocused] = React.useState(false);
  // "Search everything": mail, contacts, events and files of every account
  // (webmail global search palette).
  const [globalSearchOpen, setGlobalSearchOpen] = React.useState(false);
  const openSearchEverything = () => {
    setSearchFocused(false);
    searchInputRef.current?.blur();
    setGlobalSearchOpen(true);
  };
  React.useEffect(() => {
    // Keep local input in sync when the store is cleared externally
    // (e.g. clearing the search from the chips row).
    if (storeSearchQuery !== searchInput && storeSearchQuery === '') {
      setSearchInput('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeSearchQuery]);
  React.useEffect(() => {
    if (searchInput === storeSearchQuery) return;
    const trimmed = searchInput.trim();
    if (trimmed.length > 0 && trimmed.length < 2) return;
    const id = setTimeout(() => setSearchQuery(searchInput), 600);
    return () => clearTimeout(id);
  }, [searchInput, storeSearchQuery, setSearchQuery]);
  // The X in the field clears the text and keeps the keyboard up; on an empty
  // field, which has an X too while it has focus, it closes the search and
  // the panel under it (#127). iOS has no back button to leave the field.
  const clearOrCloseSearch = React.useCallback(() => {
    if (searchInput.length > 0) {
      setSearchInput('');
      setSearchQuery('');
      return;
    }
    setSearchFocused(false);
    searchInputRef.current?.blur();
  }, [searchInput, setSearchQuery]);
  const submitSearch = React.useCallback((value: string) => {
    setSearchInput(value);
    setSearchQuery(value);
    if (value.trim()) addRecentSearch(value);
    setSearchFocused(false);
  }, [setSearchQuery, addRecentSearch]);
  // A search handed over by a deep link (the search widget): run it, or with
  // no query just put the cursor in the search field.
  const searchInputRef = React.useRef<TextInput>(null);
  const pendingSearch = usePendingMailSearch((s) => s.query);
  React.useEffect(() => {
    if (pendingSearch === null) return;
    const query = usePendingMailSearch.getState().consume();
    if (query === null) return;
    if (query.trim()) submitSearch(query);
    else setTimeout(() => searchInputRef.current?.focus(), 300);
  }, [pendingSearch, submitSearch]);
  // "Find mail" on an address: the mail from that sender, as picking them
  // from the search suggestions does.
  const pendingSender = usePendingMailSearch((s) => s.from);
  React.useEffect(() => {
    if (pendingSender === null) return;
    const from = usePendingMailSearch.getState().consumeFrom();
    if (!from) return;
    setSearchInput('');
    setSearchFocused(false);
    setFilters({ ...useEmailStore.getState().filters, from });
  }, [pendingSender, setFilters]);
  // People whose name/address matches what is being typed (#845); picking
  // one turns the search into a `from:` filter like the webmail. Then the
  // senders of the mail on screen, read as typed (webmail 4c5f3d8f2).
  const contactSuggestions = React.useMemo(() => {
    const q = searchInput.trim().toLowerCase();
    if (q.length < 2) return [];
    const out: Array<{ name: string; email: string }> = [];
    for (const card of contacts) {
      const name = getContactDisplayName(card);
      for (const em of Object.values(card.emails ?? {})) {
        const address = em.address;
        if (!address) continue;
        if (name.toLowerCase().includes(q) || address.toLowerCase().includes(q)) {
          out.push({ name, email: address });
          break;
        }
      }
      if (out.length >= 4) break;
    }
    return mergePersonSuggestions(out, listSenderMatches(useEmailStore.getState().emails, q));
  }, [contacts, searchInput]);

  const activeFilterCount =
    (filters.from ? 1 : 0) +
    (filters.to ? 1 : 0) +
    (filters.subject ? 1 : 0) +
    (filters.body ? 1 : 0) +
    (filters.dateAfter ? 1 : 0) +
    (filters.dateBefore ? 1 : 0) +
    (filters.hasAttachment !== undefined ? 1 : 0) +
    (filters.isStarred !== undefined ? 1 : 0) +
    (filters.isUnread !== undefined ? 1 : 0) +
    (sizeFilterBytes(filters.minSizeKb) !== null ? 1 : 0) +
    (sizeFilterBytes(filters.maxSizeKb) !== null ? 1 : 0) +
    (filters.keyword ? 1 : 0) +
    (filters.folder && filters.folder !== 'current' ? 1 : 0);
  const hasActiveSearchOrFilter = Boolean(storeSearchQuery) || activeFilterCount > 0;
  // In the panel under the focused field, else a chip while a search is on.
  const searchEverythingAt = searchEverythingPlacement({ searchFocused, hasActiveSearchOrFilter });

  // Back first leaves the selection, then the search and filters, then goes
  // from another folder to the Inbox; only then does it leave the app (it
  // used to exit with a search or another folder still open).
  const backInbox = inboxBackTarget(mailboxes, currentMailboxId);
  const backStep = listBackStep({
    selecting: selectionMode,
    searching: hasActiveSearchOrFilter || searchInput.length > 0,
    outsideInbox: backInbox !== null,
  });
  const handleBack = React.useCallback(() => {
    if (backStep === 'clear-selection') {
      clearSelection();
    } else if (backStep === 'clear-search') {
      setSearchInput('');
      clearSearchAndFilters();
    } else if (backStep === 'open-inbox' && backInbox) {
      void selectMailbox(backInbox);
    }
  }, [backStep, backInbox, clearSelection, clearSearchAndFilters, selectMailbox]);
  useBackWhileFocused(backStep !== 'leave' && !covered, handleBack);
  const openRole = currentMailbox?.role;
  const folderScope = effectiveFolderScope(storeSearchQuery, filters, openRole, searchDefaultScope);
  // The default search scope leaves Spam and Trash out; "All folders" doesn't.
  const skipsTrashAndJunk = searchSkipsTrashAndJunk(storeSearchQuery, filters, openRole);
  // Accounts an "All folders" list could not reach (#1082).
  const unreachedAccounts = spansAccounts({ searchQuery: storeSearchQuery, filters, mailboxes, currentMailboxId })
    ? Object.values(accountErrors)
    : [];
  const scopeFolderName = React.useMemo(() => {
    if (folderScope === 'all' || folderScope === 'current') return null;
    const m = mailboxes.find((mb) => mb.id === folderScope);
    return m ? localizeMailboxName(m.role, m.name, t) : folderScope;
  }, [folderScope, mailboxes, t]);
  const keywordFilterLabel = React.useMemo(() => {
    if (!filters.keyword) return null;
    const id = filters.keyword.replace(/^\$label:/, '').replace(/^\$color:/, '');
    return folderKeywordDefs.find((k) => k.id === id)?.label ?? id;
  }, [filters.keyword, folderKeywordDefs]);
  const setFolderScope = (scope: string) => {
    const updated: EmailFilters = { ...filters };
    // The scope a search gets by default stays unset, so it keeps following
    // the open folder; any other pick is kept as it is.
    const isDefault = scope === SCOPE_EXCEPT_TRASH_JUNK
      ? !isTrashOrJunkRole(openRole)
      : scope === 'current' && isTrashOrJunkRole(openRole);
    if (isDefault) delete updated.folder;
    else updated.folder = scope;
    setFilters(updated);
  };

  const cycleTriStateTo = (key: 'hasAttachment' | 'isStarred' | 'isUnread', next: boolean | undefined) => {
    const updated: EmailFilters = { ...filters };
    if (next === undefined) delete updated[key];
    else updated[key] = next;
    setFilters(updated);
  };
  const cycleTriState = (key: 'hasAttachment' | 'isStarred' | 'isUnread') => {
    const current = filters[key];
    // unset → true → false → unset
    cycleTriStateTo(key, current === undefined ? true : current === true ? false : undefined);
  };

  const setFilterField = (key: keyof EmailFilters, value: string | undefined) => {
    // Read now: closing the sheet can set several fields in one go.
    const updated: EmailFilters = { ...useEmailStore.getState().filters };
    if (!value) delete updated[key];
    else (updated as Record<string, unknown>)[key] = value;
    setFilters(updated);
  };

  const [datePickerField, setDatePickerField] = React.useState<'dateAfter' | 'dateBefore' | null>(null);
  const openDatePicker = (field: 'dateAfter' | 'dateBefore') => {
    // The iOS picker sits at the bottom, where the keyboard would cover it.
    Keyboard.dismiss();
    setDatePickerField(field);
  };
  // iOS presents one Modal at a time from a screen, so the picker is drawn
  // inside the filter sheet's. Android has its own dialog.
  const renderDatePicker = () => {
    if (datePickerField === null) return null;
    const current = filters[datePickerField];
    const value = (current && dayStart(current)) || new Date();
    const close = () => setDatePickerField(null);
    const onChange = (event: DateTimePickerEvent, selected?: Date) => {
      if (Platform.OS === 'android') close();
      if (event.type === 'dismissed' || !selected) return;
      setFilterField(datePickerField, localDay(selected));
    };
    if (Platform.OS !== 'ios') {
      return <DateTimePicker value={value} mode="date" display="default" onChange={onChange} />;
    }
    // The wheels report only a turn: Done also takes the day they start on.
    const done = () => {
      if (!current) setFilterField(datePickerField, localDay(value));
      close();
    };
    return (
      <View style={StyleSheet.absoluteFill}>
        <Pressable style={styles.pickerOverlay} onPress={close} />
        <View style={styles.pickerSheet}>
          <View style={styles.pickerHeader}>
            <Pressable onPress={done} hitSlop={8}>
              <Text style={styles.pickerDone}>{t('common.done', 'Done')}</Text>
            </Pressable>
          </View>
          <DateTimePicker value={value} mode="date" display="spinner" onChange={onChange} />
        </View>
      </View>
    );
  };
  const waitingFilterCommits = React.useRef(new Set<() => void>());
  const closeFilterMenu = () => {
    for (const commit of [...waitingFilterCommits.current]) commit();
    setDatePickerField(null);
    setFilterMenuOpen(false);
  };
  // "Custom size" with nothing typed yet has no value to tell it from "Any
  // size" (webmail search-filter-panel).
  const [customSize, setCustomSize] = React.useState(false);
  const sizePreset = customSize ? 'custom' : sizePresetOf(filters.minSizeKb, filters.maxSizeKb);
  React.useEffect(() => {
    if (!keepCustomSize(customSize, filterMenuOpen, filters.minSizeKb, filters.maxSizeKb)) setCustomSize(false);
  }, [customSize, filterMenuOpen, filters.minSizeKb, filters.maxSizeKb]);
  // Clear empties every field of the sheet, also text not yet committed
  // (the fields commit after a pause): a new key remounts them.
  const [filterFormKey, setFilterFormKey] = React.useState(0);
  const clearFilters = () => {
    setCustomSize(false);
    setFilterFormKey((k) => k + 1);
    setFilters({});
  };
  // The sheet stays between the system bars and above the keyboard.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const keyboardHeight = useKeyboardObstruction(insets.bottom);
  // The sheet's window as laid out, and its tallest height in this
  // orientation: a window that resizes for the keyboard is shorter by then.
  const [filterWindow, setFilterWindow] = React.useState({ width: 0, full: 0, now: 0 });
  const onFilterBackdropLayout = (height: number) => setFilterWindow((w) => {
    const full = w.width === windowWidth ? Math.max(w.full, height) : height;
    return w.width === windowWidth && w.full === full && w.now === height ? w : { width: windowWidth, full, now: height };
  });
  const filterWindowKnown = filterWindow.width === windowWidth && filterWindow.now > 0;
  const filterFrame = filterSheetFrame(
    filterWindowKnown ? filterWindow.now : windowHeight,
    insetsBelowControls.top,
    insets.bottom,
    keyboardHeight,
    spacing.lg,
    filterWindowKnown ? filterWindow.full - filterWindow.now : 0,
  );
  const filterScrollRef = React.useRef<ScrollView>(null);
  // The size fields are near the end: bring them up once the keyboard is out.
  const revealSizeFields = () => {
    setTimeout(() => filterScrollRef.current?.scrollToEnd({ animated: true }), 350);
  };
  const pickSizePreset = (key: string) => {
    setCustomSize(key === 'custom');
    if (key === 'custom') return;
    const mb = SIZE_PRESETS_MB.find((m) => `mb${m}` === key);
    const updated: EmailFilters = { ...filters };
    delete updated.maxSizeKb;
    if (mb) updated.minSizeKb = String(mb * 1024);
    else delete updated.minSizeKb;
    setFilters(updated);
  };

  const headerTitle = React.useMemo(() => {
    if (!currentMailbox) return t('sidebar.mailboxes.inbox', 'Inbox');
    const name = localizeMailboxName(currentMailbox.role, currentMailbox.name, t);
    // Name the owning group account — a bare "Inbox" would look like the
    // user's own.
    return currentMailbox.isShared && currentMailbox.accountName
      ? `${currentMailbox.accountName} · ${name}`
      : name;
  }, [currentMailbox, t]);

  // "Empty folder" for Trash and Junk (webmail banner; #711 pagination lives
  // in the api helper).
  const [emptying, setEmptying] = React.useState(false);
  const canEmptyFolder =
    (currentRole === 'trash' || inJunk) && !!currentMailbox && (currentMailbox.totalEmails > 0 || emails.length > 0);
  // Refill short lists when deleting/moving rows leaves the viewport underfilled (#2036).
  const refillTriedRef = React.useRef<string>('');
  React.useEffect(() => {
    if (!currentMailboxId || loading || error || !networkOnline) return;
    if (visibleEmails.length >= 15 || emails.length >= totalEmails) return;
    const key = `${viewKey}:${emails.length}`;
    if (refillTriedRef.current === key) return;
    refillTriedRef.current = key;
    void loadMoreEmails();
  }, [currentMailboxId, loading, error, networkOnline, visibleEmails.length, emails.length, totalEmails, viewKey, loadMoreEmails]);

  const handleEmptyFolder = () => {
    if (!currentMailbox || emptying) return;
    const prompt = emptyFolderPrompt(currentMailbox, false, headerTitle);
    // A switch of accounts leaves the alert open.
    const login = signedInLogin();
    const empty = async () => {
      assertSignedIn(login);
      await apiEmptyMailbox(currentMailbox.originalId ?? currentMailbox.id, currentOwnerAccountId);
    };
    Alert.alert(
      t(prompt.titleKey, prompt.titleDefault, prompt.values),
      t(prompt.messageKey, prompt.messageDefault, prompt.values),
      [
        { text: t('common.cancel', 'Cancel'), style: 'cancel' },
        {
          text: t(prompt.confirmKey, prompt.confirmDefault, prompt.values),
          style: 'destructive',
          onPress: () => {
            setEmptying(true);
            void empty()
              // Also after a refusal: the rest of the folder is gone.
              .finally(async () => {
                clearSelection();
                await Promise.allSettled([refreshEmails(), fetchMailboxes()]);
              })
              .catch((err: unknown) => {
                Alert.alert(
                  t('email_list.error', 'Error'),
                  err instanceof Error ? err.message : t('mailbox_context_menu.toast_error_empty', 'Failed to empty folder'),
                );
              })
              .finally(() => setEmptying(false));
          },
        },
      ],
    );
  };

  // Load mailboxes and select inbox on mount (joining the load sign-in
  // started rather than queueing another)
  React.useEffect(() => {
    if (mailboxes.length === 0) {
      void ensureMailboxes();
    }
  }, [ensureMailboxes, mailboxes.length]);

  // A `mail/folder/<ref>` link opens its folder once the folders are here;
  // one that names no folder of this account leaves the list as it is.
  const pendingFolder = usePendingMailFolder((s) => s.ref);
  const messagePending = usePendingMailMessage((s) => s.pending !== null);
  React.useEffect(() => {
    if (pendingFolder === null) return;
    if (mailboxes.length === 0) {
      let cancelled = false;
      void ensureMailboxes().catch(() => undefined).finally(() => {
        if (cancelled) return;
        if (folderLinkGivesWay({
          mailboxCount: useEmailStore.getState().mailboxes.length,
          ref: usePendingMailFolder.getState().ref,
          waitingRef: pendingFolder,
          messagePending: usePendingMailMessage.getState().pending !== null,
        })) {
          usePendingMailFolder.getState().consume();
        }
      });
      return () => { cancelled = true; };
    }
    const pending = usePendingMailFolder.getState();
    const id = pending.ref === null ? null : resolveFolderRef(pending.ref, mailboxes);
    const selects = !!id && id !== currentMailboxId;
    if (selects) pending.select(id);
    pending.consume();
    if (!id) return;
    clearSearchAndFilters();
    if (!selects) return;
    void selectMailbox(id).finally(() => {
      if (usePendingMailFolder.getState().selecting === id) pending.select(null);
    });
  }, [pendingFolder, messagePending, mailboxes, currentMailboxId, selectMailbox, clearSearchAndFilters, ensureMailboxes]);

  React.useEffect(() => {
    if (mailboxes.length > 0 && !currentMailboxId) {
      const own = ownMailboxes(mailboxes);
      const inbox = own.find((m) => m.role === 'inbox') || own[0];
      if (!inbox) return;
      void selectMailbox(inbox.id);
    }
  }, [mailboxes, currentMailboxId, selectMailbox]);

  // The selection toolbar's actions, in bar order. What doesn't fit the
  // list column goes into a "More" menu, the least used first.
  type SelectionAction = 'restore' | 'star' | 'read' | 'unread' | 'tag' | 'move' | 'spam' | 'archive' | 'delete';
  const restoreTo = currentRole === 'trash' && currentMailboxId && selectedEmails.length > 0
    ? restoreTargetForAll(selectedEmails, currentMailboxId, mailboxes, identities.map((i) => i.email), listAccountId)
    : undefined;
  const selectionActions: Array<{ key: SelectionAction; label: string; icon: React.ReactNode; onPress: () => void }> = [
    ...(restoreTo ? [{
      key: 'restore' as const,
      label: t('recover_deleted.restore', 'Restore'),
      icon: <Restore size={20} color={c.text} />,
      onPress: () => handleBatchMovePick(restoreTo),
    }] : []),
    ...(canArchiveSelection ? [{
      key: 'archive' as const,
      label: t('context_menu.archive', 'Archive'),
      icon: <Archive size={20} color={c.text} />,
      onPress: () => reportFailure(handleBulkArchive()),
    }] : []),
    {
      key: 'delete',
      label: t('email_list.batch_actions.delete', 'Delete'),
      icon: <Trash2 size={20} color={c.error} />,
      onPress: () => reportFailure(handleBulkDelete()),
    },
    {
      key: 'move',
      label: t('email_viewer.move', 'Move'),
      icon: <FolderInput size={20} color={c.text} />,
      onPress: () => setBatchMoveOpen(true),
    },
    {
      key: 'read',
      label: allSelectedAreRead
        ? t('email_list.batch_actions.mark_unread', 'Mark as unread')
        : t('email_list.batch_actions.mark_read', 'Mark as read'),
      icon: allSelectedAreRead ? <MailIcon size={20} color={c.text} /> : <MailOpen size={20} color={c.text} />,
      onPress: () => reportFailure(handleBulkMarkReadToggle()),
    },
    {
      key: 'tag',
      label: t('context_menu.tag', 'Tag'),
      icon: <Tag size={20} color={c.text} />,
      onPress: () => setTagSheetOpen(true),
    },
    {
      key: 'star',
      label: allSelectedAreStarred ? t('context_menu.unstar', 'Unstar') : t('context_menu.star', 'Star'),
      icon: (
        <Star
          size={20}
          color={allSelectedAreStarred ? c.starred : c.text}
          fill={allSelectedAreStarred ? c.starred : 'transparent'}
        />
      ),
      onPress: () => reportFailure(handleBulkStar()),
    },
    ...(selectionMixedRead ? [{
      key: 'unread' as const,
      label: t('email_list.batch_actions.mark_unread', 'Mark as unread'),
      icon: <MailIcon size={20} color={c.text} />,
      onPress: () => reportFailure(handleBulkSetRead(false)),
    }] : []),
    ...(canSpamSelection ? [{
      key: 'spam' as const,
      label: inJunk ? t('context_menu.not_spam', 'Not spam') : t('context_menu.mark_as_spam', 'Report spam'),
      icon: inJunk ? <ShieldCheck size={20} color={c.text} /> : <ShieldAlert size={20} color={c.text} />,
      onPress: () => reportFailure(handleBulkSpam()),
    }] : []),
  ];
  const toolbarFit = fitToolbarActions(selectionActions.map((a) => a.key), {
    width: selectionBarWidth,
    // Padding (sm each side), the close button and the count (min 24 + xs each side).
    reserved: spacing.sm * 2 + headerLeading + componentSizes.buttonLg + 24 + spacing.xs * 2,
    button: componentSizes.buttonLg,
    overflowOrder: ['spam', 'unread', 'star', 'tag', 'read', 'move', 'restore', 'archive', 'delete'],
  });

  const renderSearchPill = (compact: boolean) => (
    <MailSearchPill
      inputRef={searchInputRef}
      value={searchInput}
      onChangeText={setSearchInput}
      onSubmit={() => submitSearch(searchInput)}
      onClear={clearOrCloseSearch}
      onFocus={() => setSearchFocused(true)}
      // Delay so a tap on a recent-search row lands before the list hides.
      onBlur={() => { setTimeout(() => setSearchFocused(false), 150); }}
      closable={searchFocused}
      compact={compact}
    >
      {compact && (searchFocused || activeFilterCount > 0) && (
        <Pressable
          style={[styles.inlineFilterButton, activeFilterCount > 0 && styles.inlineFilterButtonActive]}
          onPress={() => setFilterMenuOpen(true)}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={filterButtonLabel(activeFilterCount, t)}
        >
          <Filter size={activeFilterCount > 0 ? 14 : 16} color={activeFilterCount > 0 ? c.primaryForeground : c.textMuted} />
          {activeFilterCount > 0 && (
            <Text style={styles.inlineFilterCount}>{activeFilterCount}</Text>
          )}
        </Pressable>
      )}
    </MailSearchPill>
  );

  const renderSearchBar = (inHeader: boolean) => (
    <View style={[styles.searchBar, inHeader && styles.searchBarInHeader]}>
      <Pressable
        style={styles.checkboxButton}
        onPress={toggleSelectAllVisible}
        hitSlop={6}
        accessibilityRole="checkbox"
        accessibilityLabel={selectAll.label}
        accessibilityState={{ checked: selectAll.checked }}
      >
        {allSelected ? (
          <SquareCheck size={18} color={c.primary} />
        ) : selectionMode ? (
          <View style={styles.checkboxIndeterminate}>
            <Minus size={14} color={c.background} />
          </View>
        ) : (
          <Square size={18} color={c.textMuted} />
        )}
      </Pressable>
      {renderSearchPill(false)}
      <Pressable
        style={styles.filterButton}
        onPress={() => setSortMenuOpen(true)}
        accessibilityRole="button"
        accessibilityLabel={t('email_list.sort.title', 'Sort')}
        accessibilityValue={currentSortChoice ? { text: sortChoiceLabel(currentSortChoice, t) } : undefined}
      >
        {currentSortChoice === 'newest' ? (
          <ArrowDownWideNarrow size={18} color={c.textMuted} />
        ) : currentSortChoice === 'oldest' ? (
          <ArrowUpNarrowWide size={18} color={c.primary} />
        ) : (
          <ArrowUpDown size={18} color={c.primary} />
        )}
      </Pressable>
      <Pressable
        style={[styles.filterButton, activeFilterCount > 0 && styles.filterButtonActive]}
        onPress={() => setFilterMenuOpen(true)}
        accessibilityRole="button"
        accessibilityLabel={filterButtonLabel(activeFilterCount, t)}
      >
        <Filter size={18} color={activeFilterCount > 0 ? c.primary : c.textMuted} />
        {activeFilterCount > 0 && (
          <View style={styles.filterBadge}>
            <Text style={styles.filterBadgeText}>{activeFilterCount}</Text>
          </View>
        )}
      </Pressable>
    </View>
  );

  const showPhoneFolderSubheader =
    !isSplit && !selectionMode && (Boolean(filters.keyword) || (!!currentMailbox && currentRole !== 'inbox'));

  return (
    <View
      ref={rootRef}
      onLayout={reportListColumn}
      style={[styles.container, { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }]}
    >
      {/* Header */}
      {selectionMode ? (
        // Keyed apart from the normal header: reused in place, its title
        // kept the "1 email selected" label for screen readers.
        <View
          key="selection-header"
          style={besideControls([styles.header, styles.selectionHeader])}
          onLayout={(e) => setSelectionBarWidth(e.nativeEvent.layout.width)}
        >
          {/* Beside seven buttons a phone or the list pane has room for the
              number only; the full label wrapped to three lines there. */}
          <Text
            style={[styles.headerTitle, styles.selectionCount]}
            numberOfLines={1}
            accessibilityLabel={selectedLabel}
          >
            {selectionCountOnly ? String(selectedIds.size) : selectedLabel}
          </Text>
          {toolbarFit.visible.map((key) => {
            const action = selectionActions.find((a) => a.key === key)!;
            return (
              <Pressable
                key={key}
                onPress={action.onPress}
                style={styles.headerButton}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={action.label}
              >
                {action.icon}
              </Pressable>
            );
          })}
          {toolbarFit.overflow.length > 0 ? (
            <Pressable
              onPress={() => setSelectionMoreOpen(true)}
              style={styles.headerButton}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('email_list.batch_actions.more', 'More actions')}
            >
              <MoreVertical size={20} color={c.text} />
            </Pressable>
          ) : null}
          <Pressable
            onPress={clearSelection}
            style={styles.headerButton}
            accessibilityRole="button"
            accessibilityLabel={t('email_list.batch_actions.clear_selection', 'Clear selection')}
          >
            <X size={20} color={c.text} />
          </Pressable>
        </View>
      ) : !isSplit ? (
        <MailPhoneHeader
          key="phone-header"
          sidebarDocked={sidebarDocked}
          onOpenDrawer={(accountMenu) => {
            setDrawerOpenAccountMenu(accountMenu);
            setDrawerOpen(true);
          }}
          action={{
            icon: importing
              ? <ActivityIndicator size="small" color={c.textMuted} />
              : <MoreVertical size={20} color={c.text} />,
            label: t('email_list.batch_actions.more', 'More actions'),
            onPress: () => setHeaderMoreOpen(true),
          }}
        >
          {renderSearchPill(true)}
        </MailPhoneHeader>
      ) : (
        <View key="header" style={besideControls([styles.header, sidebarDocked && styles.headerWithoutMenu])}>
          {!sidebarDocked && (
            <HeaderMenuButton
              onPress={() => {
                setDrawerOpenAccountMenu(false);
                setDrawerOpen(true);
              }}
              accessibilityLabel={t('sidebar.mobile.toggle_menu', 'Toggle menu')}
            />
          )}
          <Text style={[styles.headerTitle, shortHeight && styles.headerTitleShort]} numberOfLines={1}>
            {headerTitle}
          </Text>
          {/* A phone in landscape has room for a few rows only: the search
              shares the header row instead of taking its own. */}
          {shortHeight ? renderSearchBar(true) : <View style={{ flex: 1 }} />}
          <Pressable
            onPress={() => { void handleImport(); }}
            style={styles.headerButton}
            disabled={importing}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('email_viewer.import_email', 'Import .eml or .zip')}
          >
            {importing ? (
              <ActivityIndicator size="small" color={c.textMuted} />
            ) : (
              <Upload size={20} color={c.textMuted} />
            )}
          </Pressable>
          <Image
            // The white logo vanished on the light header.
            source={resolvedTheme === 'light' ? LOGO_ON_LIGHT : LOGO_ON_DARK}
            style={styles.headerLogo}
            resizeMode="contain"
          />
        </View>
      )}
      {showPhoneFolderSubheader && <MailListSubheader title={headerTitle} />}
      <OrgAnnouncementBanner />

      {/* Search bar (split view only; phone embeds search in the unified header) */}
      {isSplit && !selectionMode && !shortHeight && renderSearchBar(false)}

      {searchEverythingAt === 'panel' && (
        <View style={styles.recentSearches}>
          <Pressable
            // Not recentSearchMain: flex 1 in this column left the row's
            // height out, and the chips below were drawn over it.
            style={styles.searchEverythingRow}
            onPress={openSearchEverything}
            accessibilityRole="button"
            testID="search-everything"
          >
            <Search size={12} color={c.textMuted} />
            <Text style={styles.recentSearchText} numberOfLines={1}>{t('global_search.title', 'Search everything')}</Text>
          </Pressable>
          {!searchInput.trim() && recentSearches.length > 0 && (
            <>
              <Text style={styles.recentSearchesTitle}>{t('advanced_search.suggestions_recent', 'Recent searches')}</Text>
              {recentSearches.slice(0, 5).map((q) => (
                <View key={q} style={styles.recentSearchRow}>
                  <Pressable style={styles.recentSearchMain} onPress={() => submitSearch(q)}>
                    <Search size={12} color={c.textMuted} />
                    <Text style={styles.recentSearchText} numberOfLines={1}>{q}</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => removeRecentSearch(q)}
                    hitSlop={18}
                    accessibilityRole="button"
                    accessibilityLabel={t('advanced_search.suggestions_remove_recent', 'Remove from recent searches')}
                  >
                    <X size={12} color={c.textMuted} />
                  </Pressable>
                </View>
              ))}
            </>
          )}
          {contactSuggestions.length > 0 && (
            <>
              <Text style={styles.recentSearchesTitle}>{t('advanced_search.suggestions_people', 'People')}</Text>
              {contactSuggestions.map((p) => (
                <Pressable
                  key={p.email}
                  // Not recentSearchMain, as for Search everything: its flex 1
                  // left the row's height out and the chips covered it.
                  style={styles.recentSearchRow}
                  onPress={() => {
                    setSearchInput('');
                    setSearchFocused(false);
                    setFilters({ ...filters, from: p.email });
                  }}
                >
                  <SenderAvatar name={p.name} email={p.email} size={20} />
                  <Text style={styles.recentSearchText} numberOfLines={1}>
                    {p.name && p.name !== p.email ? `${p.name} · ${p.email}` : p.email}
                  </Text>
                </Pressable>
              ))}
            </>
          )}
        </View>
      )}

      {hasActiveSearchOrFilter && (
        <View style={styles.filterChipsRow}>
          {searchEverythingAt === 'chips' ? (
            <FilterChip
              icon={<Search size={12} color={c.textSecondary} />}
              label={t('global_search.title', 'Search everything')}
              onPress={openSearchEverything}
            />
          ) : null}
          {storeSearchQuery ? (
            <FilterChip
              icon={<Search size={12} color={c.textSecondary} />}
              label={storeSearchQuery}
              onRemove={() => { setSearchInput(''); setSearchQuery(''); }}
            />
          ) : null}
          {(storeSearchQuery || activeFilterCount > 0) && (
            <FilterChip
              icon={<Folder size={12} color={c.textSecondary} />}
              label={
                skipsTrashAndJunk
                  ? t('advanced_search.all_folders_except_spam_trash', 'All folders except Spam and Trash')
                  : folderScope === 'all'
                  ? t('email_list.scope_all_folders', 'All folders')
                  : folderScope === 'current'
                    ? t('email_list.scope_this_folder', 'This folder')
                    : scopeFolderName ?? ''
              }
              onPress={() => setFilterMenuOpen(true)}
            />
          )}
          {keywordFilterLabel ? (
            <FilterChip
              icon={<Tag size={12} color={c.textSecondary} />}
              label={keywordFilterLabel}
              onRemove={() => setFilterField('keyword', undefined)}
            />
          ) : null}
          {filters.from ? (
            <FilterChip
              label={t('email_list.filter_chip', '{field}: {value}', { field: t('advanced_search.from', 'From'), value: filters.from })}
              onRemove={() => setFilterField('from', undefined)}
            />
          ) : null}
          {filters.to ? (
            <FilterChip
              label={t('email_list.filter_chip', '{field}: {value}', { field: t('advanced_search.to', 'To'), value: filters.to })}
              onRemove={() => setFilterField('to', undefined)}
            />
          ) : null}
          {filters.subject ? (
            <FilterChip
              label={t('email_list.filter_chip', '{field}: {value}', { field: t('advanced_search.subject', 'Subject'), value: filters.subject })}
              onRemove={() => setFilterField('subject', undefined)}
            />
          ) : null}
          {filters.body ? (
            <FilterChip
              label={t('email_list.filter_chip', '{field}: {value}', { field: t('advanced_search.body', 'Body'), value: filters.body })}
              onRemove={() => setFilterField('body', undefined)}
            />
          ) : null}
          {filters.dateAfter ? (
            <FilterChip
              icon={<Calendar size={12} color={c.textSecondary} />}
              label={t('email_list.filter_chip', '{field}: {value}', { field: t('advanced_search.date_after', 'After'), value: filters.dateAfter })}
              onRemove={() => setFilterField('dateAfter', undefined)}
            />
          ) : null}
          {filters.dateBefore ? (
            <FilterChip
              icon={<Calendar size={12} color={c.textSecondary} />}
              label={t('email_list.filter_chip', '{field}: {value}', { field: t('advanced_search.date_before', 'Before'), value: filters.dateBefore })}
              onRemove={() => setFilterField('dateBefore', undefined)}
            />
          ) : null}
          {filters.isUnread !== undefined && (
            <FilterChip
              icon={filters.isUnread
                ? <MailIcon size={12} color={c.textSecondary} />
                : <MailOpen size={12} color={c.textSecondary} />}
              label={filters.isUnread ? t('advanced_search.unread', 'Unread') : t('advanced_search.read', 'Read')}
              onRemove={() => cycleTriStateTo('isUnread', undefined)}
            />
          )}
          {filters.isStarred !== undefined && (
            <FilterChip
              icon={<Star size={12} color={c.starred} fill={filters.isStarred ? c.starred : 'transparent'} />}
              label={filters.isStarred ? t('email_list.starred', 'Starred') : t('advanced_search.not_starred', 'Not starred')}
              onRemove={() => cycleTriStateTo('isStarred', undefined)}
            />
          )}
          {filters.hasAttachment !== undefined && (
            <FilterChip
              icon={<Paperclip size={12} color={c.textSecondary} />}
              label={filters.hasAttachment
                ? t('advanced_search.has_attachment', 'Has attachment')
                : t('advanced_search.no_attachment', 'No attachment')}
              onRemove={() => cycleTriStateTo('hasAttachment', undefined)}
            />
          )}
          {sizeFilterBytes(filters.minSizeKb) !== null ? (
            <FilterChip
              label={sizeChipLabel('min', filters.minSizeKb ?? '', t)}
              onRemove={() => setFilterField('minSizeKb', undefined)}
            />
          ) : null}
          {sizeFilterBytes(filters.maxSizeKb) !== null ? (
            <FilterChip
              label={sizeChipLabel('max', filters.maxSizeKb ?? '', t)}
              onRemove={() => setFilterField('maxSizeKb', undefined)}
            />
          ) : null}
          <Pressable
            onPress={() => {
              setSearchInput('');
              setCustomSize(false);
              setFilterFormKey((k) => k + 1);
              clearSearchAndFilters();
            }}
            style={styles.clearAllButton}
            hitSlop={6}
            accessibilityRole="button"
          >
            <Text style={styles.clearAllText}>{t('advanced_search.clear', 'Clear')}</Text>
          </Pressable>
        </View>
      )}

      {/* Recover deleted items, from the account's own Trash (mounted only there) */}
      {currentMailbox?.role === 'trash' && <TrashRecoveryLink mailbox={currentMailbox} />}
      {/* How long the server keeps mail in Trash and Junk (organisation.retention) */}
      <RetentionNotice role={currentRole} />

      {canEmptyFolder && !selectionMode && (
        <View style={styles.emptyFolderBanner}>
          <Text style={styles.emptyFolderHint} numberOfLines={2}>
            {inJunk
              ? t('email_list.empty_folder.junk_hint', 'You can empty the Junk folder to permanently remove all messages.')
              : t('email_list.empty_folder.trash_hint', 'You can empty the Trash folder to permanently remove all messages.')}
          </Text>
          <Pressable onPress={handleEmptyFolder} disabled={emptying} style={styles.emptyFolderButton} hitSlop={6}>
            {emptying ? (
              <ActivityIndicator size="small" color={c.error} />
            ) : (
              <Text style={styles.emptyFolderButtonText}>{t('email_list.empty_folder.button', 'Empty folder')}</Text>
            )}
          </Pressable>
        </View>
      )}

      <OfflineBanner hint={emails.length > 0 ? t('email_list.showing_cached', 'Showing cached mail') : undefined} />
      <ServerStatusBanner
        onRetry={() => {
          // As the error view's Retry: with no folder selected refreshEmails()
          // returns at once.
          if (mailboxes.length === 0 || !currentMailboxId) void fetchMailboxes();
          else void refreshEmails();
        }}
      />

      {failedOps.length > 0 && (
        <View style={[styles.emptyFolderBanner, { borderColor: c.error }]}>
          <Text style={styles.emptyFolderHint} numberOfLines={2}>
            {t('email_list.outbox_failed', `${failedOps.length} changes could not be saved to the server.`, { count: failedOps.length })}
            {failedOps[0]?.lastError ? ` ${failedOps[0].lastError}` : ''}
          </Text>
          <Pressable onPress={() => { void retryFailedOps(); }} style={styles.emptyFolderButton} hitSlop={6}>
            <Text style={[styles.emptyFolderButtonText, { color: c.primary }]}>{t('common.retry', 'Retry')}</Text>
          </Pressable>
          <Pressable onPress={discardFailedOps} style={styles.emptyFolderButton} hitSlop={6}>
            <Text style={styles.emptyFolderButtonText}>{t('email_list.outbox_discard', 'Discard')}</Text>
          </Pressable>
        </View>
      )}

      {unreachedAccounts.length > 0 && (
        <View style={[styles.emptyFolderBanner, { borderColor: c.error }]}>
          <Text style={styles.emptyFolderHint} numberOfLines={2}>
            {t('unified_mailbox.accounts_failed', '{count, plural, one {# account could not be loaded} other {# accounts could not be loaded}}', { count: unreachedAccounts.length })}
            {`: ${unreachedAccounts[0]}`}
          </Text>
        </View>
      )}

      {/* Email list */}
      {(() => {
        const viewState = resolveMailListViewState({
          refusedAccountId,
          emailHydrated,
          hasRestoredSession,
          authLoading,
          loading,
          error,
          networkOnline,
          mailboxCount: mailboxes.length,
          emailCount: emails.length,
        });
        if (viewState === 'refused' && refusedAccountId) {
          return <RefusedAccountPrompt accountId={refusedAccountId} />;
        }
        if (viewState === 'loading') {
          return (
            <View style={styles.loadingContainer}>
              <ActivityIndicator color={c.primary} />
              <Text style={styles.loadingText}>{t('email_list.loading', 'Loading emails...')}</Text>
            </View>
          );
        }
        if (viewState === 'error' || viewState === 'offline_empty') {
          return (
            <View style={styles.loadingContainer}>
              <Text style={styles.errorText}>
                {networkOnline && error
                  ? error
                  : t('email_list.offline_nothing_cached', 'No connection. Showing nothing because no mail has been cached yet.')}
              </Text>
              <Pressable
                onPress={() => {
                  // A failed first load left no folders behind (lazy provisioning,
                  // #217): retry the mailbox fetch — refreshEmails() would return
                  // immediately with no folder selected.
                  if (mailboxes.length === 0 || !currentMailboxId) void fetchMailboxes();
                  else void refreshEmails();
                }}
              >
                <Text style={styles.retryText}>{t('common.retry', 'Retry')}</Text>
              </Pressable>
            </View>
          );
        }
        if (viewState === 'no_mailboxes') {
          return (
            <View style={styles.loadingContainer}>
              <Text style={styles.loadingText}>{t('email_list.no_mailboxes', 'No mailboxes found')}</Text>
              <Text style={styles.hintText}>
                {t('email_list.no_mailboxes_hint', 'Check that your JMAP account has mail capability.')}
              </Text>
              <Pressable onPress={() => { void fetchMailboxes(); }}>
                <Text style={styles.retryText}>{t('common.retry', 'Retry')}</Text>
              </Pressable>
            </View>
          );
        }
        if (viewState === 'empty_folder') {
          return (
            <View style={styles.loadingContainer}>
              <Text style={styles.loadingText}>
                {hasActiveSearchOrFilter
                  ? t('email_list.no_search_results', 'No emails found')
                  : t('email_list.no_emails_in', `No emails in ${headerTitle}`, { folder: headerTitle })}
              </Text>
              {currentMailbox && !hasActiveSearchOrFilter ? (
                <Text style={styles.hintText}>
                  {t('email_list.folder_counts', '{total} total · {unread} unread', {
                    total: currentMailbox.totalEmails,
                    unread: currentMailbox.unreadEmails,
                  })}
                </Text>
              ) : null}
            </View>
          );
        }
        return (
        <SwipeLockedFlatList
          ref={listRef}
          data={visibleEmails}
          keyExtractor={emailKeyExtractor}
          renderItem={renderEmailRow}
          // Without it FlatList gives its cells a new render function on each
          // of its own renders, and every mounted row re-renders with it.
          strictMode
          keyboardShouldPersistTaps="handled"
          ItemSeparatorComponent={EmailRowSeparator}
          contentContainerStyle={styles.listContent}
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={7}
          updateCellsBatchingPeriod={50}
          removeClippedSubviews={Platform.OS === 'android'}
          onEndReached={handleEndReached}
          onEndReachedThreshold={0.3}
          onScrollBeginDrag={scrollMonitor.start}
          onMomentumScrollEnd={scrollMonitor.stop}
          refreshing={pullRefresh.refreshing}
          onRefresh={pullRefresh.onRefresh}
          {...rowHoverListProps}
        />
        );
      })()}

      <ComposeFab onPress={() => onComposePress?.()} split={isSplit} />

      {!sidebarDocked && (
        <SidebarDrawer
          visible={drawerOpen}
          openAccountMenu={drawerOpenAccountMenu}
          onClose={() => {
            setDrawerOpen(false);
            setDrawerOpenAccountMenu(false);
          }}
        />
      )}
      <GlobalSearchSheet
        visible={globalSearchOpen}
        initialQuery={searchInput}
        onClose={() => setGlobalSearchOpen(false)}
        navigation={navigation}
      />
      <ListAttachmentOpener ref={attachmentOpenerRef} />

      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        visible={filterMenuOpen}
        transparent
        animationType="fade"
        onRequestClose={closeFilterMenu}
      >
        <TouchableWithoutFeedback accessible={false} onPress={closeFilterMenu}>
          <View
            style={[styles.filterBackdrop, { paddingTop: filterFrame.paddingTop, paddingBottom: filterFrame.paddingBottom }]}
            onLayout={(e) => onFilterBackdropLayout(e.nativeEvent.layout.height)}
          >
            <TouchableWithoutFeedback accessible={false}>
              <View style={[styles.filterMenu, { maxHeight: filterFrame.maxHeight }]}>
                <View style={styles.filterMenuHeader}>
                  <Text style={styles.filterMenuTitle}>{t('email_list.filter_title', 'Filter emails')}</Text>
                  <View style={styles.filterMenuHeaderActions}>
                    <Pressable
                      onPress={clearFilters}
                      style={styles.filterMenuHeaderBtn}
                      hitSlop={6}
                      accessibilityRole="button"
                    >
                      <RotateCcw size={12} color={c.textSecondary} />
                      <Text style={styles.filterMenuHeaderBtnText}>{t('advanced_search.clear', 'Clear')}</Text>
                    </Pressable>
                    <Pressable
                      onPress={closeFilterMenu}
                      style={styles.filterMenuClose}
                      hitSlop={10}
                      accessibilityRole="button"
                      accessibilityLabel={t('common.close', 'Close')}
                    >
                      <X size={16} color={c.textSecondary} />
                    </Pressable>
                  </View>
                </View>

                <ScrollView
                  key={filterFormKey}
                  ref={filterScrollRef}
                  style={styles.filterMenuScroll}
                  contentContainerStyle={styles.filterMenuBody}
                  keyboardShouldPersistTaps="handled"
                >
                  <View style={styles.filterFieldRow}>
                    <View style={styles.filterFieldHalf}>
                      <Text style={styles.filterFieldLabel}>{t('advanced_search.from', 'From')}</Text>
                      <DebouncedFilterInput
                        value={filters.from ?? ''}
                        onCommit={(v) => setFilterField('from', v)}
                        waiting={waitingFilterCommits}
                        accessibilityLabel={t('advanced_search.from', 'From')}
                        placeholder={t('advanced_search.from_placeholder', 'Sender email or name')}
                        placeholderTextColor={c.textMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={styles.filterFieldInput}
                      />
                    </View>
                    <View style={styles.filterFieldHalf}>
                      <Text style={styles.filterFieldLabel}>{t('advanced_search.to', 'To')}</Text>
                      <DebouncedFilterInput
                        value={filters.to ?? ''}
                        onCommit={(v) => setFilterField('to', v)}
                        waiting={waitingFilterCommits}
                        accessibilityLabel={t('advanced_search.to', 'To')}
                        placeholder={t('advanced_search.to_placeholder', 'Recipient email or name')}
                        placeholderTextColor={c.textMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={styles.filterFieldInput}
                      />
                    </View>
                  </View>

                  <View>
                    <Text style={styles.filterFieldLabel}>{t('advanced_search.subject', 'Subject')}</Text>
                    <DebouncedFilterInput
                      value={filters.subject ?? ''}
                      onCommit={(v) => setFilterField('subject', v)}
                      waiting={waitingFilterCommits}
                      accessibilityLabel={t('advanced_search.subject', 'Subject')}
                      placeholder={t('advanced_search.subject_placeholder', 'Subject contains...')}
                      placeholderTextColor={c.textMuted}
                      style={styles.filterFieldInput}
                    />
                  </View>

                  <View>
                    <Text style={styles.filterFieldLabel}>{t('advanced_search.body', 'Body')}</Text>
                    <DebouncedFilterInput
                      value={filters.body ?? ''}
                      onCommit={(v) => setFilterField('body', v)}
                      waiting={waitingFilterCommits}
                      accessibilityLabel={t('advanced_search.body', 'Body')}
                      placeholder={t('advanced_search.body_placeholder', 'Body contains...')}
                      placeholderTextColor={c.textMuted}
                      style={styles.filterFieldInput}
                    />
                  </View>

                  {/* Folder scope (#788): all folders by default for a search,
                      the open folder, or one picked from the account's tree. */}
                  <View>
                    <Text style={styles.filterFieldLabel}>{t('advanced_search.folder', 'Folder')}</Text>
                    <View style={styles.filterToggleGroup}>
                      <ScopeChip
                        label={t('advanced_search.all_folders_except_spam_trash', 'All folders except Spam and Trash')}
                        active={skipsTrashAndJunk}
                        onPress={() => setFolderScope(SCOPE_EXCEPT_TRASH_JUNK)}
                      />
                      <ScopeChip
                        label={t('email_list.scope_all_folders', 'All folders')}
                        active={folderScope === 'all' && !skipsTrashAndJunk}
                        onPress={() => setFolderScope('all')}
                      />
                      <ScopeChip
                        label={t('email_list.scope_this_folder', 'This folder')}
                        active={folderScope === 'current'}
                        onPress={() => setFolderScope('current')}
                      />
                    </View>
                    {/* Every folder, as a tree (it was a flat list cut at 12). */}
                    <View style={styles.scopeFolderList}>
                      {searchScopeFolders(scopedMailboxes, currentMailboxId).map((m) => (
                        <View key={m.id} style={{ marginLeft: m.depth * spacing.lg }}>
                          <ScopeChip
                            label={localizeMailboxName(m.role, m.name, t)}
                            active={folderScope === m.id}
                            onPress={() => setFolderScope(m.id)}
                          />
                        </View>
                      ))}
                    </View>
                  </View>

                  <View style={styles.filterFieldRow}>
                    <View style={styles.filterFieldHalf}>
                      <Text style={styles.filterFieldLabel}>{t('advanced_search.date_after', 'After')}</Text>
                      <Pressable
                        style={styles.filterDateButton}
                        onPress={() => openDatePicker('dateAfter')}
                      >
                        <Calendar size={14} color={c.textMuted} />
                        <Text style={[styles.filterDateText, !filters.dateAfter && styles.filterDateTextEmpty]}>
                          {filters.dateAfter || 'YYYY-MM-DD'}
                        </Text>
                        {filters.dateAfter ? (
                          <Pressable
                            onPress={() => setFilterField('dateAfter', undefined)}
                            hitSlop={12}
                            accessibilityRole="button"
                            accessibilityLabel={t('advanced_search.clear', 'Clear')}
                          >
                            <X size={14} color={c.textMuted} />
                          </Pressable>
                        ) : null}
                      </Pressable>
                    </View>
                    <View style={styles.filterFieldHalf}>
                      <Text style={styles.filterFieldLabel}>{t('advanced_search.date_before', 'Before')}</Text>
                      <Pressable
                        style={styles.filterDateButton}
                        onPress={() => openDatePicker('dateBefore')}
                      >
                        <Calendar size={14} color={c.textMuted} />
                        <Text style={[styles.filterDateText, !filters.dateBefore && styles.filterDateTextEmpty]}>
                          {filters.dateBefore || 'YYYY-MM-DD'}
                        </Text>
                        {filters.dateBefore ? (
                          <Pressable
                            onPress={() => setFilterField('dateBefore', undefined)}
                            hitSlop={12}
                            accessibilityRole="button"
                            accessibilityLabel={t('advanced_search.clear', 'Clear')}
                          >
                            <X size={14} color={c.textMuted} />
                          </Pressable>
                        ) : null}
                      </Pressable>
                    </View>
                  </View>

                  {/* Size (webmail 1.19 filter panel): the usual "larger than"
                      steps, or a custom range in KB. */}
                  <View>
                    <Text style={styles.filterFieldLabel}>{t('advanced_search.size', 'Size')}</Text>
                    <View style={styles.filterToggleGroup}>
                      <ScopeChip
                        label={t('advanced_search.any_size', 'Any size')}
                        active={sizePreset === 'any'}
                        onPress={() => pickSizePreset('any')}
                      />
                      {SIZE_PRESETS_MB.map((mb) => (
                        <ScopeChip
                          key={mb}
                          label={t('advanced_search.larger_than_mb', 'Larger than {size} MB', { size: mb })}
                          active={sizePreset === `mb${mb}`}
                          onPress={() => pickSizePreset(`mb${mb}`)}
                        />
                      ))}
                      <ScopeChip
                        label={t('advanced_search.custom_size', 'Custom size')}
                        active={sizePreset === 'custom'}
                        onPress={() => pickSizePreset('custom')}
                      />
                    </View>
                    {sizePreset === 'custom' && (
                      <View style={[styles.filterFieldRow, styles.filterSizeRow]}>
                        <View style={styles.filterFieldHalf}>
                          <DebouncedFilterInput
                            value={filters.minSizeKb ?? ''}
                            onCommit={(v) => setFilterField('minSizeKb', v.trim())}
                            waiting={waitingFilterCommits}
                            placeholder={t('advanced_search.size_min', 'Larger than (KB)')}
                            accessibilityLabel={t('advanced_search.size_min', 'Larger than (KB)')}
                            placeholderTextColor={c.textMuted}
                            keyboardType="number-pad"
                            onFocus={revealSizeFields}
                            style={styles.filterFieldInput}
                            testID="advanced-search-min-size"
                          />
                        </View>
                        <View style={styles.filterFieldHalf}>
                          <DebouncedFilterInput
                            value={filters.maxSizeKb ?? ''}
                            onCommit={(v) => setFilterField('maxSizeKb', v.trim())}
                            waiting={waitingFilterCommits}
                            placeholder={t('advanced_search.size_max', 'Smaller than (KB)')}
                            accessibilityLabel={t('advanced_search.size_max', 'Smaller than (KB)')}
                            placeholderTextColor={c.textMuted}
                            keyboardType="number-pad"
                            onFocus={revealSizeFields}
                            style={styles.filterFieldInput}
                            testID="advanced-search-max-size"
                          />
                        </View>
                      </View>
                    )}
                  </View>

                  <View style={styles.filterToggleGroup}>
                    <TriToggle
                      icon={<Paperclip size={14} color={c.textSecondary} />}
                      label={t('email_list.has_attachment', 'Has attachment')}
                      value={filters.hasAttachment}
                      onPress={() => cycleTriState('hasAttachment')}
                    />
                    <TriToggle
                      icon={<Star size={14} color={c.starred} fill={filters.isStarred ? c.starred : 'transparent'} />}
                      label={t('advanced_search.starred', 'Starred')}
                      value={filters.isStarred}
                      onPress={() => cycleTriState('isStarred')}
                    />
                    <TriToggle
                      icon={
                        filters.isUnread === false ? (
                          <MailOpen size={14} color={c.textSecondary} />
                        ) : (
                          <MailIcon size={14} color={c.textSecondary} />
                        )
                      }
                      label={filters.isUnread === false ? t('advanced_search.read', 'Read') : t('advanced_search.unread', 'Unread')}
                      value={filters.isUnread}
                      onPress={() => cycleTriState('isUnread')}
                    />
                  </View>
                </ScrollView>
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
        {Platform.OS === 'ios' && renderDatePicker()}
      </Modal>
      {Platform.OS !== 'ios' && renderDatePicker()}

      {/* Every account's folders are offered: a move into another account's
          folder is a copy+delete through the blob (webmail 1.7.2). */}
      <MoveSheet
        visible={pendingMoveId !== null}
        onClose={() => setPendingMoveId(null)}
        mailboxes={mailboxes}
        currentMailboxId={pendingMoveCurrentId}
        onPick={(toId) => {
          const id = pendingMoveId;
          setPendingMoveId(null);
          if (id && currentMailboxId && toId !== pendingMoveCurrentId) {
            const allKeys = idsForRow(id);
            const ids = idsForRow(id, 'move');
            if (ids.length === 0) sayNothingTaken('move', allKeys.length, emails.filter((e) => allKeys.includes(rowKeyOf(e))));
            else if (ids.length > 1) reportFailure(moveEmailsToMailbox(ids, toId));
            else reportFailure(moveToMailboxAction(ids[0], currentMailboxId, toId));
          }
        }}
      />

      <ActionSheet
        visible={selectionMoreOpen && selectionMode && toolbarFit.overflow.length > 0}
        title={selectedLabel}
        onClose={() => setSelectionMoreOpen(false)}
        items={[
          ...toolbarFit.overflow.map((key) => {
            const action = selectionActions.find((a) => a.key === key)!;
            return {
              key,
              label: action.label,
              icon: action.icon,
              destructive: key === 'delete',
              onPress: () => {
                setSelectionMoreOpen(false);
                // A sheet opened from here waits for this one to go (iOS
                // drops a Modal shown while another is dismissing).
                setTimeout(action.onPress, Platform.OS === 'ios' ? 350 : 0);
              },
            };
          }),
          {
            key: 'select-all',
            label: selectAll.label,
            icon: allSelected ? <SquareCheck size={20} color={c.primary} /> : <Square size={20} color={c.text} />,
            onPress: () => {
              setSelectionMoreOpen(false);
              toggleSelectAllVisible();
            },
          },
        ]}
      />
      <ActionSheet
        visible={headerMoreOpen}
        title={t('email_list.batch_actions.more', 'More actions')}
        onClose={() => setHeaderMoreOpen(false)}
        items={[
          {
            key: 'sort',
            label: t('email_list.sort.title', 'Sort'),
            icon: <ArrowUpDown size={20} color={c.text} />,
            onPress: () => {
              setHeaderMoreOpen(false);
              setTimeout(() => setSortMenuOpen(true), Platform.OS === 'ios' ? 350 : 0);
            },
          },
          {
            key: 'filter',
            label: t('email_list.filter_title', 'Filter emails'),
            icon: <Filter size={20} color={activeFilterCount > 0 ? c.primary : c.text} />,
            onPress: () => {
              setHeaderMoreOpen(false);
              setTimeout(() => setFilterMenuOpen(true), Platform.OS === 'ios' ? 350 : 0);
            },
          },
          {
            key: 'select-all',
            label: selectAll.label,
            icon: allSelected ? <SquareCheck size={20} color={c.primary} /> : <Square size={20} color={c.text} />,
            onPress: () => {
              setHeaderMoreOpen(false);
              toggleSelectAllVisible();
            },
          },
          {
            key: 'import',
            label: t('email_viewer.import_email', 'Import .eml or .zip'),
            icon: <Upload size={20} color={c.text} />,
            onPress: () => {
              setHeaderMoreOpen(false);
              setTimeout(() => { void handleImport(); }, Platform.OS === 'ios' ? 350 : 0);
            },
          },
        ]}
      />
      <ActionSheet
        visible={sortMenuOpen}
        title={t('email_list.sort.title', 'Sort')}
        onClose={() => setSortMenuOpen(false)}
        items={[
          ...SORT_CHOICES.map((choice) => ({
            key: choice.key,
            label: sortChoiceLabel(choice.key, t),
            trailing: currentSortChoice === choice.key ? <Check size={16} color={c.primary} /> : undefined,
            onPress: () => {
              setSortMenuOpen(false);
              const changes = sortChoiceChanges(choice.key, messageListOrderScope, currentRole);
              if (!changes) return;
              const { updateSetting } = useSettingsStore.getState();
              if (changes.messageListOrder) updateSetting('messageListOrder', changes.messageListOrder);
              updateSetting('mailSortAscending', changes.mailSortAscending);
              if (changes.messageListOrderScope) updateSetting('messageListOrderScope', changes.messageListOrderScope);
              invalidateListOrder();
            },
          })),
          ...(currentSortChoice === null ? [{
            key: 'custom',
            label: t('email_list.sort.custom', 'Custom order (in Settings)'),
            trailing: <Check size={16} color={c.primary} />,
            onPress: () => setSortMenuOpen(false),
          }] : []),
        ]}
      />

      <MoveSheet
        visible={batchMoveOpen}
        onClose={() => setBatchMoveOpen(false)}
        mailboxes={mailboxes}
        currentMailboxId={moveSheetCurrentId(mailboxes, currentMailboxId, selectedEmails)}
        onPick={handleBatchMovePick}
      />

      <TagSheet
        visible={tagSheetOpen}
        onClose={() => setTagSheetOpen(false)}
        keywords={folderKeywordDefs}
        selectedEmails={selectedEmails}
        onToggle={handleBatchTagToggle}
        allowNewTag={!currentOwnerAccountId}
      />
    </View>
  );
}

function FilterChip({
  icon,
  label,
  onRemove,
  onPress,
}: {
  icon?: React.ReactNode;
  label: string;
  /** Per-chip removal (webmail search-chips X). */
  onRemove?: () => void;
  onPress?: () => void;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  return (
    <Pressable
      style={styles.chip}
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole={onPress ? 'button' : undefined}
    >
      {icon}
      <Text style={styles.chipText} numberOfLines={1}>{label}</Text>
      {onRemove ? (
        <Pressable
          onPress={onRemove}
          hitSlop={8}
          style={styles.chipRemove}
          accessibilityRole="button"
          accessibilityLabel={t('email_list.remove_filter', 'Remove filter {label}', { label })}
        >
          <X size={12} color={c.textMuted} />
        </Pressable>
      ) : null}
    </Pressable>
  );
}

function ScopeChip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  return (
    <Pressable
      onPress={onPress}
      style={[styles.triToggle, active && styles.triToggleOn]}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
    >
      <Text style={[styles.triToggleText, active && styles.triToggleTextOn]} numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

function TriToggle({
  icon,
  label,
  value,
  onPress,
}: {
  icon: React.ReactNode;
  label: string;
  value: boolean | undefined;
  onPress: () => void;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const state =
    value === true ? 'on' : value === false ? 'off' : 'unset';
  return (
    <Pressable
      onPress={onPress}
      style={[
        styles.triToggle,
        state === 'on' && styles.triToggleOn,
        state === 'off' && styles.triToggleOff,
      ]}
      accessibilityRole="button"
      accessibilityState={{ selected: state !== 'unset' }}
    >
      {icon}
      <Text
        style={[
          styles.triToggleText,
          state === 'on' && styles.triToggleTextOn,
          state === 'off' && styles.triToggleTextOff,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  container: { flex: 1, backgroundColor: c.background },

  // Header - matches web mobile-header: h-14 (56px), px-4, border-b
  header: {
    ...screenHeaderRow,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
    gap: spacing.md,
  },
  // Eight 44 dp buttons fit a 412 dp phone only without the header's gaps;
  // Delete was pushed off the screen.
  // With the sidebar docked the title starts the row, off the edge.
  headerWithoutMenu: { paddingLeft: spacing.lg },
  inlineFilterButton: {
    minWidth: 28,
    height: 28,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
  },
  inlineFilterButtonActive: {
    gap: 3,
    paddingHorizontal: 8,
    backgroundColor: c.primary,
  },
  inlineFilterCount: {
    fontSize: 11,
    fontWeight: '700',
    color: c.primaryForeground,
    lineHeight: 14,
  },
  selectionHeader: { gap: 0, paddingLeft: spacing.lg, paddingRight: spacing.sm },
  selectionCount: { flex: 1, minWidth: 24, marginRight: spacing.xs },
  selectedAvatarCircle: {
    width: componentSizes.avatarMd,
    height: componentSizes.avatarMd,
    borderRadius: radius.full,
    backgroundColor: c.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerButton: {
    width: componentSizes.buttonLg, height: componentSizes.buttonLg, // h-11 w-11 = 44px
    alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.full,
  },
  headerTitle: { ...typography.h3, color: c.text, flexShrink: 1 }, // text-lg font-semibold
  headerLogo: {
    width: 28,
    height: 28,
    // Kept off the edge as before the shared header padding.
    marginRight: spacing.sm,
  },

  // Search - matches web search bar styling
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: spacing.lg,
    marginVertical: spacing.sm,
    gap: spacing.sm,
  },
  searchBarInHeader: { flex: 1, marginHorizontal: 0, marginVertical: 0 },
  headerTitleShort: { flexShrink: 1, maxWidth: 180 },
  checkboxButton: {
    width: componentSizes.buttonMd, height: componentSizes.buttonMd,
    alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.xs,
  },
  filterButton: {
    width: componentSizes.buttonMd, height: componentSizes.buttonMd,
    alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.xs,
    position: 'relative',
  },
  filterButtonActive: {
    backgroundColor: c.muted,
  },
  filterBadge: {
    position: 'absolute',
    top: 2,
    right: 2,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: c.primary,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  filterBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: c.primaryForeground,
    lineHeight: 14,
  },
  filterChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.full,
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
    maxWidth: 200,
  },
  chipText: {
    ...typography.caption,
    color: c.textSecondary,
    flexShrink: 1,
  },
  chipRemove: {
    width: 16,
    height: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  recentSearches: {
    flexShrink: 0,
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    backgroundColor: c.popover,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.sm,
    paddingVertical: spacing.xs,
  },
  recentSearchesTitle: {
    ...typography.caption,
    color: c.textMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
  },
  recentSearchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    minHeight: 36,
    gap: spacing.sm,
  },
  recentSearchMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  searchEverythingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    minHeight: 44,
    flexShrink: 0,
  },
  recentSearchText: { ...typography.body, color: c.text, flexShrink: 1 },
  emptyFolderBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface,
  },
  emptyFolderHint: { ...typography.caption, color: c.textSecondary, flex: 1 },
  emptyFolderButton: { paddingHorizontal: spacing.sm, paddingVertical: 4 },
  emptyFolderButtonText: { ...typography.captionMedium, color: c.error },
  clearAllButton: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
  },
  clearAllText: {
    ...typography.captionMedium,
    color: c.primary,
  },
  filterBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
  },
  filterMenu: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: c.popover,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
  },
  filterMenuHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  filterMenuTitle: {
    ...typography.bodySemibold,
    color: c.text,
  },
  filterMenuHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  filterMenuHeaderBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.xs,
  },
  filterMenuHeaderBtnText: {
    ...typography.caption,
    color: c.textSecondary,
  },
  filterMenuClose: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.xs,
  },
  filterMenuScroll: { flexGrow: 0, flexShrink: 1 },
  filterMenuBody: {
    padding: spacing.lg,
    gap: spacing.md,
  },
  filterFieldRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  filterFieldHalf: { flex: 1 },
  filterSizeRow: { marginTop: spacing.sm },
  filterFieldLabel: {
    ...typography.caption,
    color: c.textMuted,
    marginBottom: 4,
  },
  filterFieldInput: {
    ...typography.body,
    color: c.text,
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    height: 32,
  },
  filterDateButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    height: 32,
  },
  filterDateText: {
    ...typography.body,
    color: c.text,
    flex: 1,
  },
  filterDateTextEmpty: {
    color: c.textMuted,
  },
  filterToggleGroup: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: 4,
  },
  scopeFolderList: { alignItems: 'flex-start', gap: spacing.xs, marginTop: spacing.sm },
  triToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
  },
  triToggleOn: {
    backgroundColor: c.muted,
    borderColor: c.primary,
  },
  triToggleOff: {
    backgroundColor: c.muted,
    borderColor: c.border,
  },
  triToggleText: {
    ...typography.caption,
    color: c.textMuted,
  },
  triToggleTextOn: {
    color: c.primary,
    fontWeight: '500',
  },
  triToggleTextOff: {
    color: c.textMuted,
    textDecorationLine: 'line-through',
  },
  pickerOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  pickerSheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: c.popover,
    paddingBottom: spacing.xl,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderTopWidth: 1,
    borderColor: c.border,
  },
  pickerHeader: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  pickerDone: {
    ...typography.bodyMedium,
    color: c.primary,
  },

  // Email list - matches web email-list-item
  listContent: { paddingBottom: LIST_BOTTOM_CLEARANCE },
  emailRow: {
    flexDirection: 'row',
    paddingHorizontal: spacing.lg,      // px-4 = 16px
    paddingVertical: spacing.md,        // py-3 = 12px (density-item-py)
    gap: spacing.md,                    // gap-3 = 12px (density-item-gap)
    borderBottomWidth: 1,
    borderBottomColor: c.border,   // border-b border-border
  },
  // Webmail: unread rows get bg-accent/30. Opaque, since the row covers
  // its swipe actions.
  emailRowUnread: { backgroundColor: mix(c.accent, c.background, 0.3) },
  // Under a mouse pointer (webmail: hover:bg-muted).
  emailRowHovered: { backgroundColor: c.muted },
  emailRowPressed: { backgroundColor: c.surface },
  emailRowSelected: { backgroundColor: c.selection },
  // The message open next to the list (webmail: bg-selection with a primary
  // bar on the start edge).
  emailRowActive: {
    backgroundColor: c.selection,
    borderLeftWidth: 2,
    borderLeftColor: c.primary,
    paddingLeft: spacing.lg - 2,
  },
  // Mirrors the webmail's unread indicator: an 8px filled circle at the row's
  // start edge, vertically centered (email-list-item.tsx, fill-unread). The
  // weight/color change alone is too subtle on some device fonts (#27).
  // `top` is set per row: the dot is anchored on the row's *first* line (top
  // padding + half an avatar), not on the row's midpoint, which would drop it
  // a full line below the checkbox and avatar it reads as a column with.
  unreadDot: {
    position: 'absolute',
    left: 4,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: c.unread,
  },
  // A strip over the row's left padding (extra compact, no avatar).
  selectGutter: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: spacing.lg + spacing.sm,
    zIndex: 1,
  },
  rowCheckboxWrap: {
    width: 16,
    height: componentSizes.avatarMd,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  checkboxIndeterminate: {
    width: 18,
    height: 18,
    borderRadius: radius.xs,
    backgroundColor: c.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emailContent: { flex: 1, minWidth: 0 },
  emailHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 2,
  },
  senderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flex: 1,
    marginRight: spacing.sm,
  },
  // Sender: text-sm, font-medium (read) / font-bold (unread)
  emailFrom: { ...typography.bodyMedium, color: c.textSecondary, flexShrink: 1 },
  timeAndTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  threadBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  threadBadgeText: { ...typography.caption, color: c.textMuted },
  // Date: text-xs (12px), tabular-nums
  emailDate: { ...typography.caption, color: c.textMuted },
  subjectRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 2,
  },
  // Subject: text-sm (14px), font-semibold (unread) / font-normal (read)
  emailSubject: { ...typography.body, color: c.text, flex: 1 },
  // Preview: text-sm, leading-relaxed, line-clamp-2
  emailPreview: { ...typography.body, color: c.textSecondary, lineHeight: 20, opacity: 0.8 },
  // Unread state: text foreground + font-bold
  textUnread: { fontWeight: '600', color: c.text },
  textBold: { fontWeight: '700' },
  // Tag pill: text-[10px], rounded-full, px-1.5 py-0.5, gap-1
  tagPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 6,   // px-1.5
    paddingVertical: 2,     // py-0.5
    borderRadius: radius.full,
    gap: 4,                 // gap-1
  },
  tagDot: {
    width: componentSizes.tagDot,
    height: componentSizes.tagDot,
    borderRadius: componentSizes.tagDot / 2,
  },
  tagText: { ...typography.small, fontWeight: '500' },
  separator: { height: 0 }, // borders are on rows now

  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: spacing.sm,
  },
  loadingText: {
    ...typography.body,
    color: c.textMuted,
  },
  errorText: {
    ...typography.body,
    color: c.error,
    textAlign: 'center',
    paddingHorizontal: spacing.lg,
  },
  retryText: {
    ...typography.bodyMedium,
    color: c.primary,
    marginTop: spacing.sm,
  },
  hintText: {
    ...typography.caption,
    color: c.textMuted,
    marginTop: spacing.xs,
    textAlign: 'center',
    paddingHorizontal: spacing.lg,
  },
  });
}

export type { EmailListScreenProps };
