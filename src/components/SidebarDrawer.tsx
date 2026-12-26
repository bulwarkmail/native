import React from 'react';
import {
  View, Text, StyleSheet, Pressable, ScrollView, Modal, TextInput, Alert,
  Animated, Dimensions, Easing, ActivityIndicator,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  Inbox, Trash2, Star,
  Folder, ChevronDown, ChevronRight, X, Settings, LogOut, Check, Plus,
  Users, Tag,
  CheckCheck, FolderPlus, AlertTriangle, UserMinus, Bell, BellOff, RotateCcw,
  ArrowUp, ArrowDown, ChevronUp,
  TrashX, Mail, CalendarClock,
  Stack2,
  CursorText, Share, MoreVertical, Globe,
  type AppIcon,
} from './icons';
import { moveSharedMailAccountBy, sharedMailOrderIds, sortSharedMailAccounts } from '../lib/shared-mail-order';
import { spacing, radius, typography, type ThemePalette } from '../theme/tokens';
import { useColors, tintWithAlpha } from '../theme/colors';
import { useAnimDuration } from '../theme/dynamic';
import { useEmailStore, spannedAccounts, trashAndJunkIds } from '../stores/email-store';
import { useAuthStore } from '../stores/auth-store';
import { useAccountStore } from '../stores/account-store';
import { useSettingsStore } from '../stores/settings-store';
import { useKeywordsStore, keywordToken } from '../stores/keywords-store';
import { useLocaleStore } from '../stores/locale-store';
import { MAX_ACCOUNTS, accountRowText, serverHostLabel } from '../lib/account-utils';
import { accountServerLine } from '../lib/account-labels';
import { accountInboxUnread } from '../lib/account-inbox-unread';
import { toUnicodeEmail } from '../lib/idn';
import {
  buildMailboxTree, findTrashMailbox, flattenVisible, mailboxSubtreeIds, ownMailboxes, type MailboxNode,
} from '../lib/mailbox-tree';
import { emptyFolderMovesToTrash, emptyFolderPrompt } from '../lib/empty-folder-text';
import { localizeMailboxName } from '../lib/mailbox-label';
import { showUnifiedSection, unifiedViewOffered, visibleCrossViews } from '../lib/unified-section';
import { getAccountInitials } from '../lib/avatar-utils';
import SenderAvatar from './SenderAvatar';
import { jmapClient } from '../api/jmap-client';
import {
  markMailboxesAsRead, emptyMailbox, moveMailboxEmailsToTrash, createMailbox, updateMailbox, deleteMailbox,
} from '../api/email';
import { assertSignedIn, signedInLogin } from '../api/signed-in-login';
import { useTagCountsStore } from '../stores/tag-counts-store';
import { sidebarTagRows } from '../lib/keyword-nesting';
import { supportsMailboxSharing } from '../api/delegation';
import { MailboxShareSheet } from './sharing/MailboxShareSheet';
import { canShareMailbox } from '../lib/mailbox-share';
import { tagIdFromKeyword } from '../lib/thread-utils';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/types';
import type { Mailbox } from '../api/types';
import { MODAL_ORIENTATIONS } from '../lib/modal-orientations';
import { confirmSignOut, withUnsentWarning } from '../lib/sign-out-confirm';
import { unsentWorkOf } from '../lib/unsent-work';
import { SafeAreaModal } from './SafeAreaModal';
import { VacationDrawerBanner } from './VacationDrawerBanner';
import { DrawerPanel } from './DrawerPanel';
import { setPendingSettingsTab } from '../navigation/pending-settings-tab';
import {
  isUnifiedViewShown, showMailFolders, showUnifiedView, useUnifiedView, type UnifiedViewTarget,
} from '../navigation/unified-view';
import {
  isAccountMuted, isMailboxMuted, mailboxOverridesForAccount, mutesForLogin, resetMailboxMutes, setAccountMuted,
  setMailboxMuted, withMutesForLogin,
  type NotificationMutes,
} from '../lib/notification-mutes';
import { openUnreadFolder } from '../lib/open-unread-folder';
import { serverSupportsEmailPush } from '../lib/push-notifications';
import { mailboxIcon } from './mailbox-icons';
import { useSheetBottomInset } from '../lib/sheet-bottom-inset';
import { gateFolderActions, unreadInTree } from '../lib/folder-sheet-actions';
import { compactSharedTree, type CompactMailboxNode } from '../lib/compact-shared-mailbox';
import { useNetworkStore } from '../stores/network-store';
import { unreadRowLabel } from '../lib/unread-row-label';
import { DOCKED_WIDTH } from '../lib/use-layout';
import { openSidebarApp, useMobileSidebarApps } from '../lib/sidebar-apps';

const CHEVRON_SLOT = 20;
const INDENT_STEP = 12;
const ROW_PX_BASE = 8;

const STORAGE_KEYS = {
  expanded: 'sidebar:expandedMailboxes',
  foldersExpanded: 'sidebar:foldersExpanded',
  tagsExpanded: 'sidebar:tagsExpanded',
  collapsedTags: 'sidebar:collapsedTags',
  appsExpanded: 'sidebar:appsExpanded',
  unifiedExpanded: 'sidebar:unifiedExpanded',
};
// The shared accounts' order, per login (lib/shared-mail-order.ts).
const SHARED_ORDER_KEY = 'sidebar:sharedMailOrder';

type UnifiedRole = 'inbox' | 'sent' | 'drafts' | 'junk' | 'archive' | 'trash';
const UNIFIED_ROLES: UnifiedRole[] = ['sent', 'drafts', 'archive', 'junk', 'trash'];
// Role folders that are kept out of the own tree while a virtual row stands
// in for them (#495).
const HIDDEN_WITH_VIRTUAL_ROW = new Set(['scheduled']);

const ROLE_COLOR_FIXED: Record<string, string> = {
  inbox: '#60a5fa',
  sent: '#4ade80',
  drafts: '#a78bfa',
  junk: '#f87171',
  spam: '#f87171',
  archive: '#fbbf24',
  important: '#f97316',
  flagged: '#f59e0b',
  scheduled: '#38bdf8',
  snoozed: '#c084fc',
  memos: '#fbbf24',
};

function iconColor(c: ThemePalette, role: string | null | undefined, isSelected: boolean): string {
  if (role === 'trash') return c.textMuted;
  if (role && ROLE_COLOR_FIXED[role]) return ROLE_COLOR_FIXED[role];
  return isSelected ? c.text : c.textSecondary;
}

function RowCounts({ unread, total, showTotal, onPressUnread }: {
  unread: number;
  total: number;
  showTotal: boolean;
  /** Tap the unread badge to open the folder filtered to unread. */
  onPressUnread?: () => void;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  if (unread === 0 && (total === 0 || !showTotal)) return null;
  return (
    <View style={styles.counts}>
      {unread > 0 && (
        <Pressable
          onPress={onPressUnread}
          disabled={!onPressUnread}
          hitSlop={8}
          accessibilityRole={onPressUnread ? 'button' : undefined}
          accessibilityLabel={onPressUnread ? t('sidebar.unread_filter', 'Show unread only ({count})', { count: unread }) : undefined}
        >
          <Text style={styles.countUnread}>{unread}</Text>
        </Pressable>
      )}
      {showTotal && unread > 0 && total > 0 && <Text style={styles.countSep}>/</Text>}
      {showTotal && total > 0 && <Text style={styles.countTotal}>{total}</Text>}
    </View>
  );
}

interface SidebarRowProps {
  icon: React.ReactElement;
  label: string;
  depth: number;
  isSelected: boolean;
  /** Header for a shared/group account: styled as a section, never selected. */
  isAccountHeader?: boolean;
  unread: number;
  total: number;
  showTotal: boolean;
  hasChildren: boolean;
  isExpanded: boolean;
  /** New mail here does not notify (#78). */
  muted?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  onToggleExpand: () => void;
  onPressUnread?: () => void;
}

function SidebarRow({
  icon, label, depth, isSelected, isAccountHeader, unread, total, showTotal,
  hasChildren, isExpanded, muted, onPress, onLongPress, onToggleExpand, onPressUnread,
}: SidebarRowProps) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const leftPad = ROW_PX_BASE + depth * INDENT_STEP;
  // Which folder is open, and the unread count with the folder's name
  // ("Inbox, 3 unread"), for screen readers (webmail 7c282f1f4).
  const accessibleName = isAccountHeader ? label : unreadRowLabel(label, unread, t);
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={350}
      accessibilityRole={isAccountHeader ? 'header' : 'button'}
      accessibilityLabel={accessibleName}
      accessibilityState={isAccountHeader ? undefined : { selected: isSelected }}
      style={({ pressed }) => [
        styles.row,
        isSelected && styles.rowSelected,
        pressed && !isSelected && styles.rowPressed,
      ]}
    >
      <View style={[styles.rowIndent, { paddingLeft: leftPad }]}>
        {hasChildren ? (
          <Pressable
            onPress={onToggleExpand}
            // The 20 dp slot keeps the tree indent; the touch area reaches
            // 44 dp so a near miss doesn't open the folder instead.
            hitSlop={12}
            style={styles.chevron}
            accessibilityRole="button"
            accessibilityLabel={isExpanded ? t('sidebar.collapse', 'Collapse') : t('sidebar.expand', 'Expand')}
            accessibilityState={{ expanded: isExpanded }}
          >
            {isExpanded ? (
              <ChevronDown size={12} color={c.textMuted} />
            ) : (
              <ChevronRight size={12} color={c.textMuted} />
            )}
          </Pressable>
        ) : (
          <View style={styles.chevron} />
        )}
      </View>
      <View style={styles.rowIcon}>{icon}</View>
      <Text
        style={[
          styles.rowLabel,
          isSelected && styles.rowLabelSelected,
          isAccountHeader && styles.rowLabelAccount,
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
      {muted && (
        <View style={styles.rowMuted} accessibilityLabel={t('sidebar.notifications_muted', 'Notifications muted')}>
          <BellOff size={12} color={c.textMuted} />
        </View>
      )}
      <RowCounts unread={unread} total={total} showTotal={showTotal} onPressUnread={onPressUnread} />
      {onLongPress && !isAccountHeader && (
        <Pressable
          onPress={onLongPress}
          hitSlop={8}
          style={styles.rowMore}
          accessibilityRole="button"
          accessibilityLabel={t('sidebar.folder_options', 'Options for {name}', { name: label })}
        >
          <MoreVertical size={16} color={c.textMuted} />
        </Pressable>
      )}
    </Pressable>
  );
}

// A long-press action sheet for a folder (the webmail's folder context menu).
interface SheetAction {
  key: string;
  label: string;
  icon: AppIcon;
  destructive?: boolean;
  /** Greyed out: nothing to do (no unread mail) or no connection. */
  disabled?: boolean;
  onPress: () => void;
}

function ActionSheet({ title, note, actions, onClose }: { title: string; note?: string; actions: SheetAction[]; onClose: () => void }) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  // The Modal reaches under a tablet's taskbar: keep the last action above it.
  const bottomInset = useSheetBottomInset();
  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS} visible transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={styles.sheetOverlay} onPress={onClose} />
      <View style={[styles.sheet, { paddingBottom: spacing.xl + bottomInset }]}>
        <Text style={styles.sheetTitle} numberOfLines={1}>{title}</Text>
        {note && <Text style={[styles.sheetRowText, { paddingHorizontal: spacing.lg, color: c.textMuted }]}>{note}</Text>}
        {actions.map((a) => {
          const Icon = a.icon;
          return (
            <Pressable
              key={a.key}
              disabled={a.disabled}
              accessibilityState={{ disabled: !!a.disabled }}
              onPress={() => { onClose(); a.onPress(); }}
              style={({ pressed }) => [styles.sheetRow, pressed && styles.rowPressed, a.disabled && { opacity: 0.4 }]}
            >
              <Icon size={16} color={a.destructive ? c.error : c.textSecondary} />
              <Text style={[styles.sheetRowText, a.destructive && { color: c.error }]}>{a.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </Modal>
  );
}

// Cross-platform text prompt (Alert.prompt is iOS-only).
function NamePrompt({ title, message, initial, confirmLabel, onSubmit, onClose }: {
  title: string;
  message?: string;
  initial?: string;
  confirmLabel: string;
  onSubmit: (value: string) => void;
  onClose: () => void;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const [value, setValue] = React.useState(initial ?? '');
  // Centred above the keyboard (the field autofocuses) and the taskbar.
  const bottomInset = useSheetBottomInset();
  const submit = () => {
    const name = value.trim();
    if (!name) return;
    onClose();
    onSubmit(name);
  };
  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS} visible transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={styles.sheetOverlay} onPress={onClose} />
      <View style={[styles.promptCenter, { paddingBottom: bottomInset }]} pointerEvents="box-none">
        <View style={styles.promptCard}>
          <Text style={styles.sheetTitle}>{title}</Text>
          {message ? <Text style={styles.promptMessage}>{message}</Text> : null}
          <TextInput
            accessibilityLabel={t('mailbox_context_menu.placeholder_folder_name', 'Folder name')}
            value={value}
            onChangeText={setValue}
            placeholder={t('mailbox_context_menu.placeholder_folder_name', 'Folder name')}
            placeholderTextColor={c.textMuted}
            style={styles.promptInput}
            autoFocus
            onSubmitEditing={submit}
            returnKeyType="done"
          />
          <View style={styles.promptActions}>
            <Pressable onPress={onClose} style={styles.promptButton} hitSlop={6}>
              <Text style={styles.promptButtonText}>{t('common.cancel', 'Cancel')}</Text>
            </Pressable>
            <Pressable onPress={submit} style={styles.promptButton} hitSlop={6} disabled={!value.trim()}>
              <Text style={[styles.promptButtonText, { color: c.primary }, !value.trim() && { opacity: 0.5 }]}>{confirmLabel}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

interface SidebarDrawerProps {
  visible: boolean;
  onClose: () => void;
  /** Render as a permanent sidebar (wide screens) instead of a modal drawer. */
  docked?: boolean;
  /** Open with the account switcher expanded (e.g. from the header avatar). */
  openAccountMenu?: boolean;
}

export default function SidebarDrawer({ visible, onClose, docked = false, openAccountMenu = false }: SidebarDrawerProps) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const mailboxes = useEmailStore((s) => s.mailboxes);
  const accountSnapshots = useEmailStore((s) => s.accountSnapshots);
  const shownAccountId = useEmailStore((s) => s.activeAccountId);
  const currentMailboxId = useEmailStore((s) => s.currentMailboxId);
  const filters = useEmailStore((s) => s.filters);
  const selectMailbox = useEmailStore((s) => s.selectMailbox);
  const setFilters = useEmailStore((s) => s.setFilters);
  const clearSearchAndFilters = useEmailStore((s) => s.clearSearchAndFilters);
  const fetchMailboxes = useEmailStore((s) => s.fetchMailboxes);
  const refreshEmails = useEmailStore((s) => s.refreshEmails);
  const username = useAuthStore((s) => s.username);
  const serverUrl = useAuthStore((s) => s.serverUrl);
  const logout = useAuthStore((s) => s.logout);
  const logoutAll = useAuthStore((s) => s.logoutAll);
  const switchAccount = useAuthStore((s) => s.switchAccount);
  const requestReauth = useAuthStore((s) => s.requestReauth);
  const activeAccountId = useAuthStore((s) => s.activeAccountId);
  const accounts = useAccountStore((s) => s.accounts);
  const setDefaultAccount = useAccountStore((s) => s.setDefaultAccount);
  const showFolderTotalCount = useSettingsStore((s) => s.showFolderTotalCount);
  const includeGroupInUnified = useSettingsStore((s) => s.includeGroupInUnified);
  const unifiedCrossAccount = useSettingsStore((s) => s.unifiedCrossAccount);
  const enableCrossUnreadView = useSettingsStore((s) => s.enableCrossUnreadView);
  const enableCrossStarredView = useSettingsStore((s) => s.enableCrossStarredView);
  const enableCrossAllView = useSettingsStore((s) => s.enableCrossAllView);
  const allMutes = useSettingsStore((s) => s.notificationMutes);
  const notificationMutes = React.useMemo(() => mutesForLogin(allMutes, activeAccountId), [allMutes, activeAccountId]);
  const updateSetting = useSettingsStore((s) => s.updateSetting);
  const keywordDefs = useKeywordsStore((s) => s.keywords);
  const keywordsHydrated = useKeywordsStore((s) => s.hydrated);
  const hydrateKeywords = useKeywordsStore((s) => s.hydrate);
  const nestedTags = useKeywordsStore((s) => s.nested);
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();

  const [foldersExpanded, setFoldersExpanded] = React.useState(true);
  const [tagsExpanded, setTagsExpanded] = React.useState(true);
  const [appsExpanded, setAppsExpanded] = React.useState(true);
  const sidebarApps = useMobileSidebarApps();
  const [unifiedExpanded, setUnifiedExpanded] = React.useState(false);
  const [expandedFolders, setExpandedFolders] = React.useState<Set<string>>(() => new Set());
  // Parent tags the user folded; every other parent shows its children, as
  // the webmail opens all of them until the user folds one.
  const [collapsedTags, setCollapsedTags] = React.useState<Set<string>>(() => new Set());
  // "Show all (N)": the tags the visibility settings hide, for now.
  const [showAllTags, setShowAllTags] = React.useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = React.useState(false);
  const [sheet, setSheet] = React.useState<{ title: string; note?: string; actions: SheetAction[] } | null>(null);
  // Folder actions greyed out offline, under this note (webmail f92b7d942).
  const offlineNote = () => (useNetworkStore.getState().online
    ? undefined
    : t('menuAudit.offline_header', "You're offline. Some actions need a connection."));
  const [prompt, setPrompt] = React.useState<{
    title: string; message?: string; initial?: string; confirmLabel: string; onSubmit: (v: string) => void;
  } | null>(null);
  const [busy, setBusy] = React.useState(false);
  // The folder whose "Share" sheet is open (webmail MailboxShareDialog).
  const [sharing, setSharing] = React.useState<{ mailbox: Mailbox; name: string } | null>(null);
  const tagCounts = useTagCountsStore((s) => s.counts);
  const tagCountsGeneration = useTagCountsStore((s) => s.generation);
  const ensureTagCounts = useTagCountsStore((s) => s.ensure);

  React.useEffect(() => { if (!keywordsHydrated) void hydrateKeywords(); }, [keywordsHydrated, hydrateKeywords]);

  React.useEffect(() => {
    void (async () => {
      try {
        const [rawExp, rawFld, rawTags, rawUnified, rawCollapsedTags, rawApps] = await Promise.all([
          AsyncStorage.getItem(STORAGE_KEYS.expanded),
          AsyncStorage.getItem(STORAGE_KEYS.foldersExpanded),
          AsyncStorage.getItem(STORAGE_KEYS.tagsExpanded),
          AsyncStorage.getItem(STORAGE_KEYS.unifiedExpanded),
          AsyncStorage.getItem(STORAGE_KEYS.collapsedTags),
          AsyncStorage.getItem(STORAGE_KEYS.appsExpanded),
        ]);
        if (rawCollapsedTags) {
          try {
            const ids = JSON.parse(rawCollapsedTags) as string[];
            if (Array.isArray(ids)) setCollapsedTags(new Set(ids));
          } catch { /* ignore */ }
        }
        if (rawExp) {
          try {
            const ids = JSON.parse(rawExp) as string[];
            if (Array.isArray(ids)) setExpandedFolders(new Set(ids));
          } catch { /* ignore */ }
        } else {
          const tree = buildMailboxTree(mailboxes);
          const collect = (nodes: MailboxNode[]): string[] => {
            const ids: string[] = [];
            for (const n of nodes) {
              if (n.children.length > 0) { ids.push(n.id); ids.push(...collect(n.children)); }
            }
            return ids;
          };
          setExpandedFolders(new Set(collect(tree)));
        }
        if (rawFld != null) setFoldersExpanded(rawFld === 'true');
        if (rawTags != null) setTagsExpanded(rawTags === 'true');
        if (rawApps != null) setAppsExpanded(rawApps === 'true');
        if (rawUnified != null) setUnifiedExpanded(rawUnified === 'true');
      } catch { /* ignore */ }
    })();
  }, [mailboxes]);

  // The server's Scheduled folder is hidden while the virtual row stands in
  // for it (#495) — only when the server can actually schedule sends.
  const hideOwnRoles = React.useMemo(
    () => (jmapClient.hasDelayedSend() ? HIDDEN_WITH_VIRTUAL_ROW : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mailboxes],
  );
  const [sharedOrder, setSharedOrder] = React.useState<Record<string, string[]>>({});
  React.useEffect(() => {
    void AsyncStorage.getItem(SHARED_ORDER_KEY).then((raw) => {
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) setSharedOrder(parsed as Record<string, string[]>);
      } catch { /* ignore */ }
    }, () => undefined);
  }, []);
  // "Compact shared mailboxes" (webmail #1483): a shared account as its Inbox's row.
  const compactShared = useSettingsStore((s) => s.compactSharedMailboxes);
  const tree = React.useMemo<CompactMailboxNode[]>(() => {
    const built = buildMailboxTree(mailboxes, { hideOwnRoles });
    const shared = built.filter((n) => n.isAccountNode);
    const full = shared.length < 2 ? built : [
      ...built.filter((n) => !n.isAccountNode),
      ...sortSharedMailAccounts(shared, sharedMailOrderIds(sharedOrder, activeAccountId)),
    ];
    return compactShared ? compactSharedTree(full) : full;
  }, [mailboxes, hideOwnRoles, sharedOrder, activeAccountId, compactShared]);
  const moveSharedAccount = (accountId: string, delta: -1 | 1) => {
    if (!activeAccountId) return;
    const current = tree.filter((n) => n.isAccountNode && n.accountId).map((n) => n.accountId!);
    const next = moveSharedMailAccountBy(sharedOrder, activeAccountId, current, accountId, delta);
    if (next === sharedOrder) return;
    setSharedOrder(next);
    void AsyncStorage.setItem(SHARED_ORDER_KEY, JSON.stringify(next)).catch(() => undefined);
  };
  const visibleNodes = React.useMemo(
    () => flattenVisible(tree, expandedFolders),
    [tree, expandedFolders],
  );

  const persistExpanded = React.useCallback(async (next: Set<string>) => {
    try {
      await AsyncStorage.setItem(STORAGE_KEYS.expanded, JSON.stringify(Array.from(next)));
    } catch { /* ignore */ }
  }, []);

  const toggleExpand = React.useCallback((id: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      void persistExpanded(next);
      return next;
    });
  }, [persistExpanded]);

  const toggleSection = (key: keyof typeof STORAGE_KEYS, setter: React.Dispatch<React.SetStateAction<boolean>>) => {
    setter((prev) => {
      const next = !prev;
      void AsyncStorage.setItem(STORAGE_KEYS[key], String(next)).catch(() => {});
      return next;
    });
  };

  // The unified view the Mail tab shows in place of the folder list, if any:
  // its row is the selected one then, and no folder or tag is.
  const unifiedShown = useUnifiedView((s) => s.target);
  const allInboxesShown = isUnifiedViewShown(unifiedShown, { role: 'inbox' });
  const openUnified = (target: UnifiedViewTarget) => {
    onClose();
    showUnifiedView(target);
  };

  const handleSelect = React.useCallback((id: string) => {
    // A tag view was open: leave it so the folder shows its own mail.
    if (filters.keyword) clearSearchAndFilters();
    showMailFolders();
    void selectMailbox(id);
    onClose();
  }, [selectMailbox, onClose, filters.keyword, clearSearchAndFilters]);

  // Tap the unread count → the folder filtered to unread (webmail sidebar).
  const handleSelectUnread = React.useCallback((id: string) => {
    showMailFolders();
    void openUnreadFolder(useEmailStore, id);
    onClose();
  }, [onClose]);

  const toggleTagExpand = React.useCallback((id: string) => {
    setCollapsedTags((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      void AsyncStorage.setItem(STORAGE_KEYS.collapsedTags, JSON.stringify(Array.from(next))).catch(() => {});
      return next;
    });
  }, []);

  // Tag view (#175): every folder, messages carrying the tag.
  const selectTag = React.useCallback((id: string) => {
    showMailFolders();
    setFilters({ keyword: keywordToken(id) });
    onClose();
  }, [setFilters, onClose]);

  // Tag counts: one query pair per tag and account. A tag view lists the
  // tagged mail of the own and the shared accounts, so its badge counts all
  // of them (#1038). They are cached until an Email change is reported
  // (PF6): opening the drawer costs no request when nothing changed, and
  // while it is open a change refreshes them.
  const tagAccountsKey = React.useMemo(() => spannedAccounts(mailboxes).join('|'), [mailboxes]);
  React.useEffect(() => {
    if (!visible || !tagsExpanded || keywordDefs.length === 0 || !activeAccountId || !jmapClient.isConnected) return;
    const accounts = tagAccountsKey.split('|').map((id) => id || undefined);
    // Trash and Junk stay out of the counts as they do of the tag view (#1156).
    const excluded = Object.fromEntries(accounts.map((id) => [id ?? '', trashAndJunkIds(mailboxes, id)]));
    void ensureTagCounts(activeAccountId, keywordDefs.map((k) => k.id), accounts, excluded);
  }, [visible, tagsExpanded, keywordDefs, tagAccountsKey, mailboxes, activeAccountId, tagCountsGeneration, ensureTagCounts]);

  // The tag rows: nested under their parents with "Nested tags" on, and
  // without the tags whose visibility hides them (webmail sidebar).
  const selectedTagId = filters.keyword && !unifiedShown ? tagIdFromKeyword(filters.keyword) : null;
  const tagRows = React.useMemo(
    () => sidebarTagRows(keywordDefs, nestedTags, tagCounts, {
      showAll: showAllTags, selectedId: selectedTagId, collapsed: collapsedTags,
    }),
    [keywordDefs, nestedTags, tagCounts, showAllTags, selectedTagId, collapsedTags],
  );

  // ── Folder actions (long-press) ───────────────────────────────────────
  const refFor = (mb: Mailbox) => ({
    id: mb.originalId ?? mb.id,
    accountId: mb.isShared ? mb.accountId : undefined,
  });

  // Notification mutes (#78). Muting only takes effect through the server's
  // emailPush filter, so the actions show only where that exists. The
  // settings are keyed by the login and the server's ids: a folder of the own
  // account may carry no accountId, so the client's stands in.
  let primaryJmapAccountId: string | null = null;
  try { primaryJmapAccountId = jmapClient.accountId; } catch { primaryJmapAccountId = null; }
  const canMute = primaryJmapAccountId !== null && serverSupportsEmailPush();
  const muteAccountOf = (accountId?: string | null): string => accountId || primaryJmapAccountId || '';
  const saveMutes = (next: NotificationMutes) => (
    updateSetting('notificationMutes', withMutesForLogin(allMutes, activeAccountId, next))
  );
  const muteActionsForAccount = (accountId: string): SheetAction[] => {
    const muted = isAccountMuted(notificationMutes, accountId);
    const overrides = mailboxOverridesForAccount(notificationMutes, accountId);
    const actions: SheetAction[] = [{
      key: 'mute',
      label: muted
        ? t('mailbox_context_menu.unmute_account_notifications', 'Unmute notifications for this account')
        : t('mailbox_context_menu.mute_account_notifications', 'Mute notifications for this account'),
      icon: muted ? Bell : BellOff,
      onPress: () => saveMutes(setAccountMuted(notificationMutes, accountId, !muted)),
    }];
    if (overrides.muted.length + overrides.unmuted.length > 0) {
      actions.push({
        key: 'reset-mutes',
        label: t('mailbox_context_menu.reset_folder_notifications', 'Reset folder notification settings'),
        icon: RotateCcw,
        onPress: () => saveMutes(resetMailboxMutes(notificationMutes, accountId)),
      });
    }
    return actions;
  };
  const openOwnAccountSheet = () => {
    if (!canMute) return;
    setSheet({ title: username ?? t('sidebar.folders', 'Folders'), actions: muteActionsForAccount(muteAccountOf()) });
  };
  // `login`: the one the folder was picked in, for work confirmed in an alert
  // that a switch of accounts leaves open.
  const runFolderAction = async (
    label: string,
    work: () => Promise<unknown>,
    affectsCurrent: boolean,
    login = signedInLogin(),
  ) => {
    setBusy(true);
    try {
      assertSignedIn(login);
      await work();
    } catch (err) {
      Alert.alert(label, err instanceof Error ? err.message : String(err));
    } finally {
      // Also after a refusal: what did get written shows.
      await fetchMailboxes().catch(() => undefined);
      if (affectsCurrent) await refreshEmails().catch(() => undefined);
      setBusy(false);
    }
  };
  const markRead = (ids: string[]) => {
    const targets = ids
      .map((id) => mailboxes.find((m) => m.id === id))
      .filter((m): m is Mailbox => !!m && m.unreadEmails > 0);
    const affectsCurrent = !!currentMailboxId && ids.includes(currentMailboxId);
    void runFolderAction(
      t('mailbox_context_menu.toast_error_mark_read', 'Failed to mark as read'),
      // Past a folder the server refuses, reporting the refusal at the end.
      () => markMailboxesAsRead(targets.map(refFor)),
      affectsCurrent,
    );
  };
  const openFolderSheet = (node: MailboxNode) => {
    const mb = mailboxes.find((m) => m.id === node.id);
    if (!mb) return;
    const name = localizeMailboxName(mb.role, mb.name, t);
    const ref = refFor(mb);
    const login = signedInLogin();
    const subtree = mailboxSubtreeIds(mailboxes, mb.id);
    const actions: SheetAction[] = [
      { key: 'read', label: t('mailbox_context_menu.mark_folder_read', 'Mark folder as read'), icon: CheckCheck, onPress: () => markRead([mb.id]) },
    ];
    if (subtree.length > 1) {
      actions.push({ key: 'tree', label: t('mailbox_context_menu.mark_folder_tree_read', 'Mark folder & subfolders as read'), icon: CheckCheck, onPress: () => markRead(subtree) });
    }
    if (canMute) {
      const accountId = muteAccountOf(mb.accountId);
      const muted = isMailboxMuted(notificationMutes, accountId, ref.id);
      actions.push({
        key: 'mute',
        label: muted
          ? t('mailbox_context_menu.unmute_notifications', 'Unmute notifications')
          : t('mailbox_context_menu.mute_notifications', 'Mute notifications'),
        icon: muted ? Bell : BellOff,
        onPress: () => saveMutes(setMailboxMuted(notificationMutes, accountId, ref.id, !muted)),
      });
    }
    if (!mb.isShared) {
      actions.push({
        key: 'all',
        label: t('mailbox_context_menu.mark_all_folders_read', 'Mark all folders as read'),
        icon: CheckCheck,
        onPress: () => Alert.alert(
          t('mailbox_context_menu.mark_all_confirm_title', 'Mark all folders as read'),
          t('mailbox_context_menu.mark_all_confirm_message', 'Mark every unread message in your personal account as read?'),
          [
            { text: t('common.cancel', 'Cancel'), style: 'cancel' },
            { text: t('mailbox_context_menu.mark_all_folders_read', 'Mark all folders as read'), onPress: () => markRead(ownMailboxes(mailboxes).map((m) => m.id)) },
          ],
        ),
      });
    }
    if (mb.role === 'trash' || mb.role === 'junk' || mb.role === 'spam') {
      const prompt = emptyFolderPrompt(mb, false, name);
      actions.push({
        key: 'empty',
        label: t(prompt.titleKey, prompt.titleDefault),
        icon: TrashX,
        destructive: true,
        onPress: () => Alert.alert(
          t(prompt.titleKey, prompt.titleDefault, prompt.values),
          t(prompt.messageKey, prompt.messageDefault, prompt.values),
          [
            { text: t('common.cancel', 'Cancel'), style: 'cancel' },
            {
              text: t(prompt.confirmKey, prompt.confirmDefault, prompt.values),
              style: 'destructive',
              onPress: () => void runFolderAction(
                t('mailbox_context_menu.toast_error_empty', 'Failed to empty folder'),
                () => emptyMailbox(ref.id, ref.accountId),
                currentMailboxId === mb.id,
                login,
              ),
            },
          ],
        ),
      });
    } else if (!mb.role && mb.totalEmails > 0 && mb.myRights?.mayRemoveItems !== false) {
      const { deleteAction, permanentlyDeleteJunk } = useSettingsStore.getState();
      const movesToTrash = emptyFolderMovesToTrash(mb.role, deleteAction, permanentlyDeleteJunk);
      const scoped = mb.isShared
        ? mailboxes.filter((m) => m.isShared && m.accountId === mb.accountId)
        : ownMailboxes(mailboxes);
      const trash = findTrashMailbox(scoped);
      if (!movesToTrash || trash) {
        const prompt = emptyFolderPrompt(mb, movesToTrash, name);
        actions.push({
          key: 'empty',
          label: t('mailbox_context_menu.empty_folder', 'Empty folder'),
          icon: TrashX,
          destructive: true,
          onPress: () => Alert.alert(
            t(prompt.titleKey, prompt.titleDefault, prompt.values),
            t(prompt.messageKey, prompt.messageDefault, prompt.values),
            [
              { text: t('common.cancel', 'Cancel'), style: 'cancel' },
              {
                text: t(prompt.confirmKey, prompt.confirmDefault, prompt.values),
                style: 'destructive',
                onPress: () => void runFolderAction(
                  t('mailbox_context_menu.toast_error_empty', 'Failed to empty folder'),
                  () => (movesToTrash && trash
                    ? moveMailboxEmailsToTrash(ref.id, trash.originalId ?? trash.id, ref.accountId)
                    : emptyMailbox(ref.id, ref.accountId)),
                  currentMailboxId === mb.id,
                  login,
                ),
              },
            ],
          ),
        });
      }
    }
    if (mb.myRights?.mayCreateChild !== false) {
      actions.push({
        key: 'sub',
        label: t('mailbox_context_menu.new_subfolder', 'New subfolder...'),
        icon: FolderPlus,
        onPress: () => setPrompt({
          title: t('mailbox_context_menu.new_subfolder', 'New subfolder...'),
          message: t('mailbox_context_menu.prompt_new_subfolder', 'Enter a name for the new subfolder.'),
          confirmLabel: t('mailbox_context_menu.create', 'Create'),
          onSubmit: (value) => void runFolderAction(
            t('mailbox_context_menu.toast_error_create', 'Failed to create folder'),
            async () => {
              await createMailbox({ name: value, parentId: ref.id }, ref.accountId);
              setExpandedFolders((prev) => {
                const next = new Set(prev); next.add(mb.id); void persistExpanded(next); return next;
              });
            },
            false,
          ),
        }),
      });
    }
    if (canShareMailbox(mb, supportsMailboxSharing())) {
      actions.push({
        key: 'share',
        label: t('mailbox_context_menu.share', 'Share…'),
        icon: Share,
        onPress: () => setSharing({ mailbox: mb, name }),
      });
    }
    if (!mb.role && mb.myRights?.mayRename !== false) {
      actions.push({
        key: 'rename',
        label: t('mailbox_context_menu.rename', 'Rename...'),
        icon: CursorText,
        onPress: () => setPrompt({
          title: t('mailbox_context_menu.rename', 'Rename...'),
          message: t('mailbox_context_menu.prompt_rename', 'Enter a new name for this folder.'),
          initial: mb.name,
          confirmLabel: t('mailbox_context_menu.rename_confirm', 'Rename'),
          onSubmit: (value) => void runFolderAction(
            t('mailbox_context_menu.toast_error_rename', 'Failed to rename folder'),
            () => updateMailbox(ref.id, { name: value }, ref.accountId),
            false,
          ),
        }),
      });
    }
    if (!mb.role && mb.myRights?.mayDelete !== false) {
      actions.push({
        key: 'delete',
        label: t('mailbox_context_menu.delete_folder', 'Delete folder'),
        icon: Trash2,
        destructive: true,
        onPress: () => Alert.alert(
          t('mailbox_context_menu.delete_confirm_title', 'Delete folder'),
          t('mailbox_context_menu.delete_confirm_message', `Permanently delete the folder "${mb.name}"? This action cannot be undone.`, { name: mb.name }),
          [
            { text: t('common.cancel', 'Cancel'), style: 'cancel' },
            {
              text: t('common.delete', 'Delete'),
              style: 'destructive',
              onPress: () => void runFolderAction(
                t('mailbox_context_menu.toast_error_delete', 'Failed to delete folder'),
                async () => {
                  await deleteMailbox(ref.id, ref.accountId, { onDestroyRemoveEmails: mb.totalEmails > 0 });
                  if (currentMailboxId === mb.id) {
                    const inbox = ownMailboxes(mailboxes).find((m) => m.role === 'inbox');
                    if (inbox) void selectMailbox(inbox.id);
                  }
                },
                false,
                login,
              ),
            },
          ],
        ),
      });
    }
    setSheet({
      title: name,
      note: offlineNote(),
      actions: gateFolderActions(actions, {
        offline: !useNetworkStore.getState().online,
        unreadHere: mb.unreadEmails,
        unreadBelow: unreadInTree(mb, mailboxes),
        unreadAll: ownMailboxes(mailboxes).reduce((n, m) => n + (m.unreadEmails ?? 0), 0),
      }),
    });
  };
  const openSharedAccountSheet = (node: MailboxNode) => {
    const accountId = node.accountId;
    if (!accountId) return;
    const canCreate = node.children.some((n) => n.myRights?.mayCreateChild !== false);
    const actions: SheetAction[] = [
      {
        key: 'read',
        label: t('mailbox_context_menu.mark_folder_tree_read', 'Mark folder & subfolders as read'),
        icon: CheckCheck,
        onPress: () => markRead(mailboxes.filter((m) => m.isShared && m.accountId === accountId).map((m) => m.id)),
      },
    ];
    // Reorder the shared accounts (webmail 2b3b672b7); no dragging here.
    const sharedIds = tree.filter((n) => n.isAccountNode).map((n) => n.accountId);
    const at = sharedIds.indexOf(accountId);
    if (at > 0) {
      actions.push({
        key: 'move-up',
        label: t('mailbox_context_menu.move_shared_account_up', 'Move up'),
        icon: ArrowUp,
        onPress: () => moveSharedAccount(accountId, -1),
      });
    }
    if (at >= 0 && at < sharedIds.length - 1) {
      actions.push({
        key: 'move-down',
        label: t('mailbox_context_menu.move_shared_account_down', 'Move down'),
        icon: ArrowDown,
        onPress: () => moveSharedAccount(accountId, 1),
      });
    }
    if (canMute) actions.push(...muteActionsForAccount(accountId));
    if (canCreate) {
      actions.push({
        key: 'new',
        label: t('mailbox_context_menu.new_folder', 'New folder...'),
        icon: FolderPlus,
        onPress: () => setPrompt({
          title: t('mailbox_context_menu.new_folder', 'New folder...'),
          message: t('mailbox_context_menu.prompt_new_folder', 'Enter a name for the new folder.'),
          confirmLabel: t('mailbox_context_menu.create', 'Create'),
          onSubmit: (value) => void runFolderAction(
            t('mailbox_context_menu.toast_error_create', 'Failed to create folder'),
            () => createMailbox({ name: value }, accountId),
            false,
          ),
        }),
      });
    }
    setSheet({
      title: node.name,
      note: offlineNote(),
      actions: gateFolderActions(actions, {
        offline: !useNetworkStore.getState().online,
        unreadHere: mailboxes.filter((m) => m.isShared && m.accountId === accountId).reduce((n, m) => n + (m.unreadEmails ?? 0), 0),
      }),
    });
  };

  // ── Unified rows ──────────────────────────────────────────────────────
  // Shown only when the views hold more than this account's own folders:
  // cross-account with several accounts, or group inboxes to merge (#843).
  // Counts are projected from the mailbox lists we hold: the active
  // account's (own + shared) plus, cross-account, the tucked-away snapshots
  // of the other accounts.
  const hasSharedInbox = mailboxes.some((m) => m.isShared && m.role === 'inbox');
  const unifiedInboxLabel = unifiedCrossAccount && accounts.length > 1
    ? t('sidebar.all_accounts', 'All accounts')
    : t('sidebar.unified_inbox', 'All inboxes');
  const showUnified = showUnifiedSection({
    accountCount: accounts.length, unifiedCrossAccount, includeGroupInUnified, hasSharedInbox,
  });
  const crossViews = visibleCrossViews({
    showUnified, enableCrossUnreadView, enableCrossStarredView, enableCrossAllView,
  });
  // Judged once the accounts and folders are known: at start and during an
  // account switch the lists are briefly empty.
  const unifiedGone = !!unifiedShown && accounts.length > 0 && mailboxes.length > 0
    && !unifiedViewOffered(unifiedShown, { showUnified, crossViews });
  React.useEffect(() => {
    if (unifiedGone) showMailFolders();
  }, [unifiedGone]);
  const unifiedCounts = React.useMemo(() => {
    const pools: Mailbox[][] = [mailboxes];
    if (unifiedCrossAccount) {
      for (const [id, snap] of Object.entries(accountSnapshots)) {
        if (id !== activeAccountId) pools.push(snap.mailboxes);
      }
    }
    const roleCount = (role: string): { unread: number; total: number; present: boolean } => {
      let unread = 0; let total = 0; let present = false;
      for (const pool of pools) {
        for (const m of pool) {
          if (m.isShared && !includeGroupInUnified) continue;
          if (m.role === role || (role === 'junk' && m.role === 'spam')) {
            present = true; unread += m.unreadEmails ?? 0; total += m.totalEmails ?? 0;
          }
        }
      }
      return { unread, total, present };
    };
    let crossUnread = 0;
    for (const pool of pools) {
      for (const m of pool) {
        if (m.isShared && !includeGroupInUnified) continue;
        if (!['junk', 'spam', 'sent', 'archive', 'trash', 'drafts'].includes(m.role ?? '')) crossUnread += m.unreadEmails ?? 0;
      }
    }
    return {
      inbox: roleCount('inbox'),
      roles: UNIFIED_ROLES.map((role) => ({ role, ...roleCount(role) })).filter((r) => r.present),
      crossUnread,
    };
  }, [mailboxes, accountSnapshots, activeAccountId, unifiedCrossAccount, includeGroupInUnified]);

  const unifiedIcon = (role: UnifiedRole): AppIcon => mailboxIcon(role, false, false);

  const slideX = React.useRef(new Animated.Value(-Dimensions.get('window').width)).current;
  const overlayOpacity = React.useRef(new Animated.Value(0)).current;
  const openDuration = useAnimDuration(240);
  const closeDuration = useAnimDuration(200);

  // Runs the slide-in. Kicked from both the visible effect and the Modal's
  // onShow: on the very first open the modal's native view is not attached yet
  // when the effect fires, so that first animation is dropped and the drawer
  // stays parked off-screen. Re-running it once the modal is on screen commits
  // the final offset (a no-op on every subsequent open).
  const runOpen = React.useCallback(() => {
    Animated.parallel([
      Animated.timing(slideX, { toValue: 0, duration: openDuration, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
      Animated.timing(overlayOpacity, { toValue: 1, duration: openDuration, useNativeDriver: true }),
    ]).start();
  }, [slideX, overlayOpacity, openDuration]);

  React.useEffect(() => {
    if (visible) {
      if (openAccountMenu) setAccountMenuOpen(true);
      runOpen();
    } else {
      setAccountMenuOpen(false);
      Animated.parallel([
        Animated.timing(slideX, { toValue: -Dimensions.get('window').width, duration: closeDuration, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
        Animated.timing(overlayOpacity, { toValue: 0, duration: closeDuration, useNativeDriver: true }),
      ]).start();
    }
  }, [visible, openAccountMenu, runOpen, slideX, overlayOpacity, closeDuration]);

  const hostname = React.useMemo(() => {
    if (!serverUrl) return '';
    try { return new URL(serverUrl).hostname; } catch { return serverUrl; }
  }, [serverUrl]);
  const activeAccount = React.useMemo(
    () => accounts.find((a) => a.id === activeAccountId),
    [accounts, activeAccountId],
  );
  const accountEmailFull = React.useMemo(() => {
    const email = activeAccount?.email || username;
    if (!email) return hostname;
    if (email.includes('@')) return email;
    return hostname ? `${email}@${hostname}` : email;
  }, [activeAccount, username, hostname]);
  const accountDisplayName = activeAccount?.displayName || accountEmailFull || t('settings.account.title', 'Account');
  const needsServerLine = React.useMemo(() => {
    if (!activeAccount) return false;
    const key = (activeAccount.email || activeAccount.username).trim().toLowerCase();
    return accounts.some((a) => a.id !== activeAccount.id && (a.email || a.username).trim().toLowerCase() === key);
  }, [activeAccount, accounts]);
  const headerSubtitle = React.useMemo(() => {
    const email = accountEmailFull ? toUnicodeEmail(accountEmailFull) : '';
    const server = needsServerLine && activeAccount ? accountServerLine(activeAccount, accounts) : null;
    if (server && email && accountDisplayName !== email) return `${email} (${server})`;
    if (server) return server;
    return email && accountDisplayName !== email ? email : '';
  }, [accountDisplayName, accountEmailFull, activeAccount, accounts, needsServerLine]);

  const confirmRemoveAccount = async (acc: { id: string; email: string; username: string }) => {
    const label = acc.email || acc.username;
    const unsent = await unsentWorkOf([acc.id]);
    Alert.alert(
      t('sidebar.remove_account', 'Remove account'),
      withUnsentWarning(t, t('sidebar.remove_account_confirm', `Remove ${label} from this device? You can add it back later.`, { account: label }), unsent),
      [
        { text: t('common.cancel', 'Cancel'), style: 'cancel' },
        {
          text: t('sidebar.remove_account', 'Remove account'),
          style: 'destructive',
          onPress: () => { void useAuthStore.getState().removeAccount(acc.id); },
        },
      ],
    );
  };

  const tagViewActive = !!filters.keyword;

  const panel = (
      <DrawerPanel style={styles.drawerSafe}>
        {/* Header: close + account switcher */}
        <View style={styles.header}>
          {!docked && (
            <Pressable
              onPress={onClose}
              style={styles.headerClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('common.close', 'Close')}
            >
              <X size={20} color={c.text} />
            </Pressable>
          )}
          <Pressable
            onPress={() => setAccountMenuOpen((v) => !v)}
            style={({ pressed }) => [styles.account, pressed && styles.accountPressed]}
          >
            <SenderAvatar name={accountDisplayName} email={accountEmailFull} size={36} disableImages />
            <View style={styles.accountInfo}>
              <Text style={styles.accountName} numberOfLines={1}>{accountDisplayName}</Text>
              {headerSubtitle ? (
                <Text style={styles.accountEmail} numberOfLines={1}>{headerSubtitle}</Text>
              ) : null}
            </View>
            {busy ? (
              <ActivityIndicator size="small" color={c.textMuted} />
            ) : (
              <ChevronDown
                size={16}
                color={c.textMuted}
                style={accountMenuOpen ? styles.accountChevronOpen : undefined}
              />
            )}
          </Pressable>
        </View>

        {accountMenuOpen && (
          <View style={styles.accountMenu}>
            <ScrollView style={styles.accountMenuList}>
              {accounts.map((acc) => {
                const isActive = acc.id === activeAccountId;
                // With the port when it isn't the default (see hostLabel).
                const accHost = serverHostLabel(acc.serverUrl);
                // The address leads when another account has the same name
                // (webmail 3bb9f7df8).
                const rowText = accountRowText(acc, accounts);
                // The unread waiting in its Inbox (webmail 2a726c0f4).
                const unread = accountInboxUnread(acc.id, shownAccountId, mailboxes, accountSnapshots);
                return (
                  <Pressable
                    key={acc.id}
                    onPress={() => {
                      // The server refused its stored sign-in: sign in again.
                      if (acc.needsSignIn) {
                        setAccountMenuOpen(false);
                        onClose();
                        void requestReauth(acc.id);
                        return;
                      }
                      if (isActive) {
                        // While a switch is under way this is the account it
                        // leaves: the tap calls it off. Otherwise nothing happens.
                        if (useAuthStore.getState().isLoading) {
                          setAccountMenuOpen(false);
                          onClose();
                        }
                        void switchAccount(acc.id);
                        return;
                      }
                      setAccountMenuOpen(false);
                      onClose();
                      // The account's own mail, not a unified view left open.
                      showMailFolders();
                      void switchAccount(acc.id);
                    }}
                    onLongPress={isActive ? undefined : () => confirmRemoveAccount(acc)}
                    delayLongPress={350}
                    accessibilityHint={isActive ? undefined : t('sidebar.remove_account_hint', 'Long-press to remove this account')}
                    style={({ pressed }) => [
                      styles.accountMenuRow,
                      isActive && styles.accountMenuRowActive,
                      pressed && !isActive && styles.accountMenuActionPressed,
                    ]}
                  >
                    <View style={styles.accountMenuAvatarWrap}>
                      <View style={[styles.accountMenuAvatar, { backgroundColor: acc.avatarColor }]}>
                        <Text style={styles.accountMenuAvatarText}>
                          {getAccountInitials(acc.displayName, acc.email || acc.username)}
                        </Text>
                      </View>
                      {isActive && (
                        <View style={styles.accountMenuCheckBadge}>
                          <Check size={12} color={c.primaryForeground} strokeWidth={3} />
                        </View>
                      )}
                    </View>
                    <View style={styles.accountMenuInfo}>
                      <View style={styles.accountMenuNameRow}>
                        <Text style={styles.accountMenuName} numberOfLines={1}>
                          {toUnicodeEmail(rowText.title)}
                        </Text>
                        {acc.isDefault && (
                          <Star size={12} color={c.textMuted} fill={c.textMuted} />
                        )}
                      </View>
                      {rowText.subtitle ? (
                        <Text style={styles.accountMenuHost} numberOfLines={1}>{toUnicodeEmail(rowText.subtitle)}</Text>
                      ) : null}
                      <View style={styles.accountMenuStatusRow}>
                        {acc.hasError ? (
                          <>
                            <AlertTriangle size={12} color={c.error} />
                            <Text style={[styles.accountMenuStatusText, { color: c.error }]} numberOfLines={1}>
                              {acc.needsSignIn
                                ? t('sidebar.account_sign_in_again', 'Sign in again')
                                : acc.errorMessage || t('sidebar.account_error', 'Needs attention')}
                            </Text>
                          </>
                        ) : (
                          <>
                            {/* The connection dot only means something for the
                                account the live session serves. */}
                            {isActive && (
                              <View style={[
                                styles.accountMenuStatusDot,
                                !acc.isConnected && styles.accountMenuStatusDotOffline,
                              ]} />
                            )}
                            <Text style={styles.accountMenuStatusText} numberOfLines={1}>{accHost}</Text>
                          </>
                        )}
                      </View>
                    </View>
                    {unread ? (
                      <Text
                        style={styles.countUnread}
                        accessibilityLabel={t('sidebar.account_unread', '{count} unread', { count: unread })}
                      >
                        {unread}
                      </Text>
                    ) : null}
                    {!isActive && (
                      <Pressable
                        onPress={() => confirmRemoveAccount(acc)}
                        hitSlop={8}
                        style={styles.accountMenuRemove}
                        accessibilityRole="button"
                        accessibilityLabel={t('sidebar.remove_account', 'Remove account')}
                      >
                        <UserMinus size={14} color={c.textMuted} />
                      </Pressable>
                    )}
                  </Pressable>
                );
              })}
            </ScrollView>

            {accounts.length < MAX_ACCOUNTS && (
              <>
                <View style={styles.accountMenuDivider} />
                <Pressable
                  style={({ pressed }) => [
                    styles.accountMenuAction,
                    pressed && styles.accountMenuActionPressed,
                  ]}
                  onPress={() => {
                    setAccountMenuOpen(false);
                    onClose();
                    navigation.navigate('AddAccount');
                  }}
                >
                  <Plus size={16} color={c.textSecondary} />
                  <Text style={styles.accountMenuActionText}>{t('sidebar.add_account', 'Add account')}</Text>
                </Pressable>
              </>
            )}

            <View style={styles.accountMenuDivider} />
            {accounts.length > 1 && activeAccountId && (() => {
              const active = accounts.find((a) => a.id === activeAccountId);
              if (!active || active.isDefault) return null;
              return (
                <Pressable
                  style={({ pressed }) => [
                    styles.accountMenuAction,
                    pressed && styles.accountMenuActionPressed,
                  ]}
                  onPress={() => setDefaultAccount(active.id)}
                >
                  <Star size={16} color={c.textSecondary} />
                  <Text style={styles.accountMenuActionText}>{t('sidebar.set_as_default', 'Set as default')}</Text>
                </Pressable>
              );
            })()}
            <Pressable
              style={({ pressed }) => [
                styles.accountMenuAction,
                pressed && styles.accountMenuActionPressed,
              ]}
              onPress={() => {
                setAccountMenuOpen(false);
                void unsentWorkOf(activeAccountId ? [activeAccountId] : []).then((unsent) => {
                  confirmSignOut(t, { account: accountEmailFull || undefined, unsent }, () => { onClose(); void logout(); });
                });
              }}
            >
              <LogOut size={16} color={c.textSecondary} />
              <Text style={styles.accountMenuActionText} numberOfLines={1}>
                {t('sidebar.sign_out_of', `Sign out of ${accountEmailFull || 'account'}`, { account: accountEmailFull || 'account' })}
              </Text>
            </Pressable>
            {accounts.length > 1 && (
              <Pressable
                style={({ pressed }) => [
                  styles.accountMenuAction,
                  pressed && styles.accountMenuActionPressed,
                ]}
                onPress={() => {
                  setAccountMenuOpen(false);
                  void unsentWorkOf(accounts.map((a) => a.id)).then((unsent) => {
                    confirmSignOut(t, { all: true, unsent }, () => { onClose(); void logoutAll(); });
                  });
                }}
              >
                <LogOut size={16} color={c.error} />
                <Text style={[styles.accountMenuActionText, { color: c.error }]}>
                  {t('sidebar.sign_out_all', 'Sign out of all accounts')}
                </Text>
              </Pressable>
            )}
          </View>
        )}

        <VacationDrawerBanner
          onOpenSettings={() => { onClose(); setPendingSettingsTab('vacation'); navigation.navigate('MainTabs', { screen: 'Settings' } as never); }}
        />
        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
          {/* Quick views */}
          {showUnified && (
            <Pressable
              style={({ pressed }) => [
                styles.quickRow,
                allInboxesShown && styles.rowSelected,
                pressed && !allInboxesShown && styles.rowPressed,
              ]}
              onPress={() => openUnified({ role: 'inbox' })}
              // A name of its own, like a folder row: else TalkBack read its
              // texts one by one ("All inboxes, /, 9").
              accessibilityRole="button"
              accessibilityState={{ selected: allInboxesShown }}
              accessibilityLabel={unreadRowLabel(unifiedInboxLabel, unifiedCounts.inbox.unread, t)}
            >
              <Inbox size={16} color={c.textSecondary} />
              <Text style={styles.quickRowLabel}>{unifiedInboxLabel}</Text>
              <View style={{ flex: 1 }} />
              <RowCounts unread={unifiedCounts.inbox.unread} total={unifiedCounts.inbox.total} showTotal={showFolderTotalCount} />
            </Pressable>
          )}
          <Pressable
            style={({ pressed }) => [styles.quickRow, pressed && styles.rowPressed]}
            onPress={() => { onClose(); navigation.navigate('Scheduled'); }}
          >
            <CalendarClock size={16} color={c.textSecondary} />
            <Text style={styles.quickRowLabel}>{t('sidebar.scheduled', 'Scheduled')}</Text>
          </Pressable>

          {/* Unified per-role and cross views */}
          {(showUnified || crossViews.length > 0) && (
            <>
              <Pressable style={styles.sectionHeader} onPress={() => toggleSection('unifiedExpanded', setUnifiedExpanded)}>
                {unifiedExpanded ? (
                  <ChevronDown size={14} color={c.textMuted} />
                ) : (
                  <ChevronRight size={14} color={c.textMuted} />
                )}
                <Text style={styles.sectionHeaderText}>{t('sidebar.unified_mailbox', 'Unified mailbox')}</Text>
              </Pressable>
              {unifiedExpanded && (
                <>
                  {([
                    { view: 'unread' as const, Icon: Mail, label: t('sidebar.unified_all_unread', 'All unread'), unread: unifiedCounts.crossUnread },
                    { view: 'starred' as const, Icon: Star, label: t('sidebar.unified_all_starred', 'All starred'), unread: 0 },
                    { view: 'all' as const, Icon: Stack2, label: t('sidebar.unified_all_mail', 'All mail'), unread: unifiedCounts.crossUnread },
                  ]).filter((row) => crossViews.includes(row.view)).map((row) => (
                    <SidebarRow
                      key={row.view}
                      icon={<row.Icon size={16} color={c.textSecondary} />}
                      label={row.label}
                      depth={0}
                      isSelected={isUnifiedViewShown(unifiedShown, { view: row.view })}
                      unread={row.unread}
                      total={0}
                      showTotal={false}
                      hasChildren={false}
                      isExpanded={false}
                      onPress={() => openUnified({ view: row.view })}
                      onToggleExpand={() => {}}
                    />
                  ))}
                  {showUnified && unifiedCounts.roles.map((r) => {
                    const Icon = unifiedIcon(r.role);
                    return (
                      <SidebarRow
                        key={r.role}
                        icon={<Icon size={16} color={iconColor(c, r.role, false)} />}
                        label={t(`sidebar.unified_${r.role}`, `All ${r.role}`)}
                        depth={0}
                        isSelected={isUnifiedViewShown(unifiedShown, { role: r.role })}
                        unread={r.unread}
                        total={r.total}
                        showTotal={showFolderTotalCount}
                        hasChildren={false}
                        isExpanded={false}
                        onPress={() => openUnified({ role: r.role })}
                        onToggleExpand={() => {}}
                      />
                    );
                  })}
                </>
              )}
            </>
          )}

          {/* Folders section */}
          <Pressable
            style={styles.sectionHeader}
            onPress={() => toggleSection('foldersExpanded', setFoldersExpanded)}
            // The own account's notification mutes (#78), like the webmail's
            // menu on this header.
            onLongPress={canMute ? openOwnAccountSheet : undefined}
            delayLongPress={350}
          >
            {foldersExpanded ? (
              <ChevronDown size={14} color={c.textMuted} />
            ) : (
              <ChevronRight size={14} color={c.textMuted} />
            )}
            <Text style={styles.sectionHeaderText}>{t('sidebar.folders', 'Folders')}</Text>
            <View style={{ flex: 1 }} />
            <Pressable
              style={styles.sectionSettings}
              hitSlop={8}
              // Opens the folder settings; it used to navigate to the screen
              // already shown, which only closed the drawer.
              onPress={() => {
                onClose();
                setPendingSettingsTab('folders');
                navigation.navigate('MainTabs', { screen: 'Settings' } as never);
              }}
              accessibilityRole="button"
              accessibilityLabel={t('settings.tabs.folders', 'Folders')}
            >
              <Settings size={14} color={c.textMuted} />
            </Pressable>
          </Pressable>

          {foldersExpanded && (
            mailboxes.length === 0 ? (
              <Text style={styles.empty}>{t('sidebar.loading_mailboxes', 'Loading mailboxes...')}</Text>
            ) : (
              visibleNodes.map((node) => {
                const hasChildren = node.children.length > 0;
                const isExpanded = expandedFolders.has(node.id);
                // A shared/group account's header has no mailbox behind it —
                // tapping it only opens or closes that account's folders.
                const Icon = node.isAccountNode
                  ? Users
                  : mailboxIcon(node.role, hasChildren, isExpanded);
                const isSelected = !node.isAccountNode && !tagViewActive && !unifiedShown && node.id === currentMailboxId;
                return (
                  <SidebarRow
                    key={node.id}
                    icon={
                      <Icon
                        size={16}
                        color={node.isAccountNode ? c.textMuted : iconColor(c, node.role, isSelected)}
                      />
                    }
                    label={node.isAccountNode ? node.name : (node as CompactMailboxNode).compactAccountName ?? localizeMailboxName(node.role, node.name, t)}
                    depth={node.depth}
                    isSelected={isSelected}
                    isAccountHeader={node.isAccountNode}
                    unread={node.unreadEmails}
                    total={node.totalEmails}
                    showTotal={showFolderTotalCount && !node.isAccountNode}
                    muted={canMute && (node.isAccountNode
                      ? isAccountMuted(notificationMutes, muteAccountOf(node.accountId))
                      : isMailboxMuted(notificationMutes, muteAccountOf(node.accountId), node.originalId ?? node.id))}
                    hasChildren={hasChildren}
                    isExpanded={isExpanded}
                    onPress={
                      node.isAccountNode
                        ? () => toggleExpand(node.id)
                        : () => handleSelect(node.id)
                    }
                    onLongPress={
                      node.isAccountNode
                        ? () => openSharedAccountSheet(node)
                        : () => openFolderSheet(node)
                    }
                    onToggleExpand={() => toggleExpand(node.id)}
                    onPressUnread={node.isAccountNode ? undefined : () => handleSelectUnread(node.id)}
                  />
                );
              })
            )
          )}

          {/* Tags section (#175) */}
          {keywordDefs.length > 0 && (
            <>
              <Pressable style={styles.sectionHeader} onPress={() => toggleSection('tagsExpanded', setTagsExpanded)}>
                {tagsExpanded ? (
                  <ChevronDown size={14} color={c.textMuted} />
                ) : (
                  <ChevronRight size={14} color={c.textMuted} />
                )}
                <Text style={styles.sectionHeaderText}>{t('sidebar.tags', 'Tags')}</Text>
              </Pressable>
              {tagsExpanded && tagRows.rows.map(({ node, label, hasChildren, expanded }) => {
                const counts = tagCounts[node.id];
                const isSelected = filters.keyword === keywordToken(node.id);
                const dot = c.tags[node.color]?.dot ?? c.textMuted;
                return (
                  <SidebarRow
                    key={node.id}
                    icon={<Tag size={16} color={dot} fill={dot} />}
                    label={label}
                    depth={node.depth}
                    isSelected={isSelected}
                    unread={counts?.unread ?? 0}
                    total={counts?.total ?? 0}
                    showTotal={showFolderTotalCount}
                    hasChildren={hasChildren}
                    isExpanded={expanded}
                    onPress={() => selectTag(node.id)}
                    onToggleExpand={() => toggleTagExpand(node.id)}
                  />
                );
              })}
              {tagsExpanded && (tagRows.hiddenCount > 0 || showAllTags) && (
                <SidebarRow
                  icon={showAllTags ? <ChevronUp size={16} color={c.textMuted} /> : <ChevronDown size={16} color={c.textMuted} />}
                  label={showAllTags
                    ? t('sidebar.show_fewer_tags', 'Show less')
                    : t('sidebar.show_all_tags', 'Show all ({count})', { count: tagRows.hiddenCount })}
                  depth={0}
                  isSelected={false}
                  unread={0}
                  total={0}
                  showTotal={false}
                  hasChildren={false}
                  isExpanded={false}
                  onPress={() => setShowAllTags((prev) => !prev)}
                  onToggleExpand={() => {}}
                />
              )}
            </>
          )}

          {/* Sidebar apps with "Show on mobile" */}
          {sidebarApps.length > 0 && (
            <>
              <Pressable style={styles.sectionHeader} onPress={() => toggleSection('appsExpanded', setAppsExpanded)}>
                {appsExpanded ? (
                  <ChevronDown size={14} color={c.textMuted} />
                ) : (
                  <ChevronRight size={14} color={c.textMuted} />
                )}
                <Text style={styles.sectionHeaderText}>{t('settings.tab_groups.apps', 'Apps')}</Text>
              </Pressable>
              {appsExpanded && sidebarApps.map((app) => (
                <SidebarRow
                  key={app.id}
                  icon={<Globe size={16} color={c.textSecondary} />}
                  label={app.name}
                  depth={0}
                  isSelected={false}
                  unread={0}
                  total={0}
                  showTotal={false}
                  hasChildren={false}
                  isExpanded={false}
                  onPress={() => { onClose(); void openSidebarApp(app); }}
                  onToggleExpand={() => {}}
                />
              ))}
            </>
          )}
        </ScrollView>
      </DrawerPanel>
  );

  // On a wide screen the drawer is a permanent sidebar next to the list.
  if (docked) {
    return (
      <View style={styles.docked}>
        {panel}
        {sheet && <ActionSheet title={sheet.title} note={sheet.note} actions={sheet.actions} onClose={() => setSheet(null)} />}
        {prompt && (
          <NamePrompt
            title={prompt.title}
            message={prompt.message}
            initial={prompt.initial}
            confirmLabel={prompt.confirmLabel}
            onSubmit={prompt.onSubmit}
            onClose={() => setPrompt(null)}
          />
        )}
        <MailboxShareSheet mailbox={sharing?.mailbox ?? null} name={sharing?.name} onClose={() => setSharing(null)} />
      </View>
    );
  }

  // The Modal is its own window, with its own safe-area provider; the panel
  // (DrawerPanel) pads itself from that provider's insets.
  return (
    <SafeAreaModal supportedOrientations={MODAL_ORIENTATIONS}
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
      onShow={runOpen}
    >
      <Animated.View style={[styles.overlay, { opacity: overlayOpacity }]}>
        <Pressable style={styles.overlayPress} onPress={onClose} />
      </Animated.View>

      <Animated.View style={[styles.drawer, { transform: [{ translateX: slideX }] }]}>
        {panel}
      </Animated.View>

      {sheet && <ActionSheet title={sheet.title} note={sheet.note} actions={sheet.actions} onClose={() => setSheet(null)} />}
      {prompt && (
        <NamePrompt
          title={prompt.title}
          message={prompt.message}
          initial={prompt.initial}
          confirmLabel={prompt.confirmLabel}
          onSubmit={prompt.onSubmit}
          onClose={() => setPrompt(null)}
        />
      )}
      <MailboxShareSheet mailbox={sharing?.mailbox ?? null} name={sharing?.name} onClose={() => setSharing(null)} />
    </SafeAreaModal>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  overlayPress: { flex: 1 },
  drawer: {
    position: 'absolute',
    top: 0, bottom: 0, left: 0,
    width: '85%',
    maxWidth: 340,
    backgroundColor: c.sidebar,
    borderRightWidth: 1,
    borderRightColor: c.sidebarBorder,
  },
  drawerSafe: { flex: 1 },
  docked: {
    width: DOCKED_WIDTH,
    backgroundColor: c.sidebar,
    borderRightWidth: 1,
    borderRightColor: c.sidebarBorder,
  },

  // Header
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  headerClose: {
    width: 36, height: 36,
    alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.sm,
  },
  account: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.sm,
  },
  accountPressed: { backgroundColor: c.surfaceHover },
  accountChevronOpen: { transform: [{ rotate: '180deg' }] },
  accountAvatar: {
    width: 36, height: 36,
    borderRadius: 18,
    alignItems: 'center', justifyContent: 'center',
  },
  accountAvatarText: {
    ...typography.bodySemibold,
    color: c.primaryForeground,
  },
  accountInfo: { flex: 1, minWidth: 0 },
  accountName: { ...typography.bodyMedium, color: c.text },
  accountEmail: { ...typography.caption, color: c.textMuted, marginTop: 1 },

  // Account menu - floating popover card under the header
  accountMenu: {
    marginHorizontal: spacing.sm,
    marginTop: spacing.xs,
    marginBottom: spacing.sm,
    backgroundColor: c.popover,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    overflow: 'hidden',
    // Elevation / shadow
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
    elevation: 8,
  },
  accountMenuList: {
    maxHeight: 260,
  },
  accountMenuRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
  },
  accountMenuRowActive: {
    backgroundColor: tintWithAlpha(c.primary, 0.1, c.sidebarAccent),
  },
  accountMenuAvatarWrap: {
    position: 'relative',
    width: 36, height: 36,
  },
  accountMenuAvatar: {
    width: 36, height: 36,
    borderRadius: 18,
    alignItems: 'center', justifyContent: 'center',
  },
  accountMenuAvatarText: {
    ...typography.caption,
    fontWeight: '600',
    color: c.primaryForeground,
  },
  accountMenuCheckBadge: {
    position: 'absolute',
    right: -3, bottom: -3,
    width: 16, height: 16,
    borderRadius: 8,
    backgroundColor: c.primary,
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 2,
    borderColor: c.popover,
  },
  accountMenuInfo: { flex: 1, minWidth: 0, paddingTop: 1 },
  accountMenuNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  accountMenuName: {
    ...typography.bodyMedium,
    color: c.text,
    flexShrink: 1,
    fontWeight: '600',
  },
  accountMenuHost: {
    ...typography.caption,
    color: c.textMuted,
    marginTop: 2,
  },
  accountMenuStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 4,
  },
  accountMenuStatusDot: {
    width: 6, height: 6,
    borderRadius: 3,
    backgroundColor: c.success,
  },
  accountMenuStatusDotOffline: {
    backgroundColor: c.textMuted,
  },
  accountMenuStatusText: {
    fontSize: 10,
    lineHeight: 12,
    color: c.textMuted,
    flexShrink: 1,
  },
  accountMenuRemove: {
    width: 28, height: 28,
    alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.sm,
  },
  accountMenuDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: c.border,
  },
  accountMenuAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    minHeight: 40,
  },
  accountMenuActionPressed: { backgroundColor: c.surfaceHover },
  accountMenuActionText: {
    ...typography.body,
    color: c.text,
    flexShrink: 1,
    fontSize: 13,
  },

  // Scroll
  scroll: { flex: 1 },
  scrollContent: { paddingBottom: spacing.md },

  // Section header
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: 4,
  },
  sectionHeaderText: {
    ...typography.bodySemibold,
    color: c.text,
  },
  sectionSettings: { padding: 10 },

  quickRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 44,
    marginHorizontal: spacing.sm,
    marginVertical: 1,
    paddingHorizontal: spacing.md,
    borderRadius: radius.lg,
  },
  quickRowLabel: { ...typography.body, color: c.text },

  empty: {
    ...typography.body,
    color: c.textMuted,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },

  // Row
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    marginHorizontal: spacing.sm,
    marginVertical: 1,
    paddingRight: spacing.xs,
    borderRadius: radius.lg,
  },
  rowPressed: { backgroundColor: c.surfaceHover },
  rowSelected: {
    backgroundColor: tintWithAlpha(c.primary, 0.12, c.sidebarAccent),
  },
  rowMore: {
    width: 32,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
    marginLeft: 2,
  },
  rowIndent: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
  },
  chevron: {
    width: CHEVRON_SLOT, height: CHEVRON_SLOT,
    alignItems: 'center', justifyContent: 'center',
  },
  rowIcon: {
    width: 16, height: 16,
    alignItems: 'center', justifyContent: 'center',
    marginRight: spacing.sm,
  },
  rowLabel: {
    flex: 1,
    ...typography.body,
    color: c.text,
  },
  rowLabelSelected: {
    ...typography.bodySemibold,
    color: c.text,
  },
  rowMuted: { marginLeft: spacing.xs },
  rowLabelAccount: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
    color: c.textSecondary,
  },
  counts: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 4,
    marginLeft: spacing.sm,
  },
  countUnread: {
    ...typography.caption,
    fontWeight: '600',
    color: c.text,
  },
  countSep: {
    ...typography.caption,
    color: c.textMuted,
    opacity: 0.6,
  },
  countTotal: {
    ...typography.caption,
    color: c.textMuted,
  },

  // Long-press action sheet / name prompt
  sheetOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  sheet: {
    position: 'absolute',
    left: 0, right: 0, bottom: 0,
    backgroundColor: c.popover,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderTopWidth: 1,
    borderColor: c.border,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xl,
  },
  sheetTitle: {
    ...typography.bodySemibold,
    color: c.text,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    minHeight: 44,
  },
  sheetRowText: { ...typography.body, color: c.text },
  // Centres the prompt in the space above the keyboard and the navigation bar.
  promptCenter: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
  },
  promptCard: {
    backgroundColor: c.popover,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    paddingVertical: spacing.sm,
  },
  promptMessage: { ...typography.caption, color: c.textSecondary, paddingHorizontal: spacing.lg },
  promptInput: {
    ...typography.body,
    color: c.text,
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
  },
  promptActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
  },
  promptButton: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  promptButtonText: { ...typography.bodyMedium, color: c.text },
  });
}
