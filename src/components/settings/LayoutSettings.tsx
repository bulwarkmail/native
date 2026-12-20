import React, { useEffect } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { ArrowRight, ArrowLeft, MoveVertical, PanelRight, ArrowUpDown } from '../icons';
import { SettingsSection, SettingItem, ToggleSwitch, RadioGroup, Select } from './settings-section';
import { spacing, typography, type ThemePalette } from '../../theme/tokens';
import { useColors } from '../../theme/colors';
import { useLocaleStore } from '../../stores/locale-store';
import {
  useSettingsStore,
  REPLY_QUICK_ACTIONS,
  ALL_QUICK_ACTIONS,
  type SwipeAction,
  type SwipeMode,
  type ReadingPane,
  type QuickAction,
} from '../../stores/settings-store';
import { useEmailStore } from '../../stores/email-store';
import { useKeywordsStore } from '../../stores/keywords-store';
import { usePolicyFeature, useSettingLocked } from '../../stores/policy-store';
import { type StartTab } from '../../lib/start-tab';
import { bottomQuickActionsFor, swipeActionShown, withoutArchive } from '../../lib/swipe-actions';
import {
  ORDER_PRESETS, detectPreset, presetLevels, sanitizeSortLevels,
  type OrderPreset, type MessageListOrderScope,
} from '../../lib/message-list-order';

type Translate = (key: string, fallback?: string) => string;

const swipeOptions = (t: Translate): { value: SwipeAction; label: string }[] => [
  { value: 'none',    label: t('settings.email_behavior.swipe_actions.none', 'None') },
  { value: 'archive', label: t('settings.email_behavior.swipe_actions.archive', 'Archive') },
  { value: 'delete',  label: t('settings.email_behavior.swipe_actions.delete', 'Delete') },
  { value: 'spam',    label: t('settings.email_behavior.swipe_actions.spam', 'Mark as spam') },
  { value: 'read',    label: t('settings.email_behavior.swipe_actions.mark_read', 'Toggle read') },
  { value: 'star',    label: t('settings.email_behavior.swipe_actions.star', 'Toggle star') },
  { value: 'pin',     label: t('settings.email_behavior.swipe_actions.pin', 'Pin') },
  { value: 'move',    label: t('settings.email_behavior.swipe_actions.move', 'Move to folder') },
];

const swipeModeOptions = (t: Translate): { value: SwipeMode; label: string }[] => [
  { value: 'instant', label: t('settings.layout.swipe_mode.instant', 'Instant (swipe = action)') },
  { value: 'reveal',  label: t('settings.layout.swipe_mode.reveal', 'Reveal (swipe, then tap)') },
];

const readingPaneOptions = (t: Translate): { value: ReadingPane; label: string }[] => [
  { value: 'auto', label: t('settings.layout.reading_pane.auto', 'Next to the list when there is room') },
  { value: 'off',  label: t('settings.layout.reading_pane.off', 'Off: messages open full screen') },
];

const quickActionLabels = (t: Translate): Record<QuickAction, string> => ({
  reply: t('email_viewer.reply', 'Reply'),
  replyAll: t('email_viewer.reply_all', 'Reply All'),
  forward: t('email_viewer.forward', 'Forward'),
  delete: t('email_viewer.delete', 'Delete'),
  archive: t('email_viewer.archive', 'Archive'),
  markUnread: t('settings.layout.quick_actions.mark_unread', 'Mark read/unread'),
  star: t('settings.layout.quick_actions.star', 'Star'),
  move: t('settings.email_behavior.swipe_actions.move', 'Move to folder'),
  spam: t('settings.layout.quick_actions.spam', 'Spam'),
  tag: t('settings.layout.quick_actions.tag', 'Tag'),
});

const PRESET_FALLBACKS: Partial<Record<OrderPreset, string>> = {
  chronological: 'Newest first',
  unread_first: 'Unread first',
  starred_first: 'Starred first',
  tagged_first: 'Tagged first',
};

export function LayoutSettings() {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const swipeLeftAction = useSettingsStore((s) => s.swipeLeftAction);
  const setSwipeLeftAction = useSettingsStore((s) => s.setSwipeLeftAction);
  const swipeRightAction = useSettingsStore((s) => s.swipeRightAction);
  const setSwipeRightAction = useSettingsStore((s) => s.setSwipeRightAction);
  const swipeMode = useSettingsStore((s) => s.swipeMode);
  const setSwipeMode = useSettingsStore((s) => s.setSwipeMode);
  const bottomQuickActionsRaw = useSettingsStore((s) => s.bottomQuickActions);
  const update = useSettingsStore((s) => s.updateSetting);
  const hydrated = useSettingsStore((s) => s.hydrated);
  const hydrate = useSettingsStore((s) => s.hydrate);
  const t = useLocaleStore((s) => s.t);
  // With the organisation's Archive action off, Archive is no swipe or quick
  // action, and a stored one shows as what it does (webmail
  // message-list-settings.tsx).
  const archiveEnabled = usePolicyFeature('archiveActionEnabled');
  const calendarAllowed = usePolicyFeature('calendarEnabled');
  const contactsAllowed = usePolicyFeature('contactsEnabled');
  const filesAllowed = usePolicyFeature('filesEnabled');
  const showCalendarTab = useSettingsStore((s) => s.showCalendarTab);
  const showContactsTab = useSettingsStore((s) => s.showContactsTab);
  const showFilesTab = useSettingsStore((s) => s.showFilesTab);
  const openAtStart = useSettingsStore((s) => s.openAtStart);
  const enableCalendarTasks = useSettingsStore((s) => s.enableCalendarTasks);
  const SWIPE_OPTIONS = React.useMemo(() => withoutArchive(swipeOptions(t), archiveEnabled), [t, archiveEnabled]);
  const SWIPE_MODE_OPTIONS = React.useMemo(() => swipeModeOptions(t), [t]);
  const READING_PANE_OPTIONS = React.useMemo(() => readingPaneOptions(t), [t]);
  const readingPane = useSettingsStore((s) => s.readingPane);
  const QUICK_ACTION_LABELS = React.useMemo(() => quickActionLabels(t), [t]);
  const QUICK_ACTION_OPTIONS = React.useMemo(
    () => withoutArchive(ALL_QUICK_ACTIONS.map((value) => ({ value, label: QUICK_ACTION_LABELS[value] })), archiveEnabled),
    [QUICK_ACTION_LABELS, archiveEnabled],
  );

  useEffect(() => { if (!hydrated) void hydrate(); }, [hydrated, hydrate]);

  // Message-list order presets (#718). Any change drops the cached query
  // windows so the list is re-queried under the new order.
  const messageListOrderRaw = useSettingsStore((s) => s.messageListOrder);
  const messageListOrderScope = useSettingsStore((s) => s.messageListOrderScope);
  const showAvatarsInJunk = useSettingsStore((s) => s.showAvatarsInJunk);
  const showFolderTotalCount = useSettingsStore((s) => s.showFolderTotalCount);
  const compactSharedMailboxes = useSettingsStore((s) => s.compactSharedMailboxes);
  const unifiedCrossAccount = useSettingsStore((s) => s.unifiedCrossAccount);
  const enableCrossUnreadView = useSettingsStore((s) => s.enableCrossUnreadView);
  const enableCrossStarredView = useSettingsStore((s) => s.enableCrossStarredView);
  const enableCrossAllView = useSettingsStore((s) => s.enableCrossAllView);
  const unifiedCrossAccountLocked = useSettingLocked('unifiedCrossAccount');
  const crossUnreadLocked = useSettingLocked('enableCrossUnreadView');
  const crossStarredLocked = useSettingLocked('enableCrossStarredView');
  const crossAllLocked = useSettingLocked('enableCrossAllView');
  const keywordDefs = useKeywordsStore((s) => s.keywords);
  const invalidateListOrder = useEmailStore((s) => s.invalidateListOrder);
  const order = React.useMemo(() => sanitizeSortLevels(messageListOrderRaw), [messageListOrderRaw]);
  const preset = detectPreset(order);
  const orderTagId = order.find((l) => l.criterion === 'tag')?.tagId ?? keywordDefs[0]?.id;
  const setPreset = (next: OrderPreset) => {
    if (next === 'custom') return;
    update('messageListOrder', presetLevels(next, orderTagId));
    invalidateListOrder();
  };
  const setOrderTag = (tagId: string) => {
    update('messageListOrder', presetLevels('tagged_first', tagId));
    invalidateListOrder();
  };
  const setScope = (scope: MessageListOrderScope) => {
    update('messageListOrderScope', scope);
    invalidateListOrder();
  };
  const PRESET_OPTIONS = ORDER_PRESETS.map((value) => ({
    value,
    label: t(`settings.message_list_order.preset_${value}`, PRESET_FALLBACKS[value] ?? value),
  }));
  const SCOPE_OPTIONS: { value: MessageListOrderScope; label: string }[] = [
    { value: 'inbox', label: t('settings.message_list_order.scope_inbox', 'Inbox only') },
    { value: 'all', label: t('settings.message_list_order.scope_all', 'All folders') },
  ];

  const bottomActions = bottomQuickActionsFor(bottomQuickActionsRaw, archiveEnabled);
  // Pick an action for a bar slot. If the chosen action already occupies
  // another slot, swap the two so the three slots stay unique.
  const setQuickActionSlot = (index: number, value: QuickAction) => {
    const next = [...bottomActions];
    const existing = next.indexOf(value);
    if (existing !== -1 && existing !== index) {
      next[existing] = next[index];
    }
    next[index] = value;
    update('bottomQuickActions', next);
  };
  const relocated = REPLY_QUICK_ACTIONS.filter((a) => !bottomActions.includes(a));

  const startTabOptions: { value: StartTab; label: string }[] = [
    { value: 'mail', label: t('sidebar.mail', 'Mail') },
    ...((calendarAllowed && showCalendarTab) || openAtStart === 'calendar'
      ? [{ value: 'calendar' as const, label: t('sidebar.calendar', 'Calendar') }]
      : []),
    ...((contactsAllowed && showContactsTab) || openAtStart === 'contacts'
      ? [{ value: 'contacts' as const, label: t('sidebar.contacts', 'Contacts') }]
      : []),
    ...((calendarAllowed && showCalendarTab && enableCalendarTasks) || openAtStart === 'tasks'
      ? [{ value: 'tasks' as const, label: t('sidebar.tasks', 'Tasks') }]
      : []),
  ];

  return (
    <View style={{ gap: spacing.xxxl }}>
    <SettingsSection
      title={t('settings.layout.visible_tabs.title', 'Navigation')}
      description={t('settings.layout.visible_tabs.description', 'Choose which tabs appear on this device. Mail and Settings always stay visible.')}
    >
      <SettingItem
        label={t('settings.layout.open_at_start.label', 'Open at start')}
        description={t('settings.layout.open_at_start.description', 'Choose which tab opens on a fresh start. Notification taps and links still open directly.')}
        noBorder={!calendarAllowed && !contactsAllowed && !filesAllowed}
      >
        <Select
          value={openAtStart}
          onChange={(v) => update('openAtStart', v as StartTab)}
          options={startTabOptions}
        />
      </SettingItem>
      {calendarAllowed && (
        <SettingItem
          label={t('sidebar.calendar', 'Calendar')}
          noBorder={!contactsAllowed && !filesAllowed}
        >
          <ToggleSwitch
            checked={showCalendarTab}
            onChange={(v) => update('showCalendarTab', v)}
            accessibilityLabel={t('sidebar.calendar', 'Calendar')}
          />
        </SettingItem>
      )}
      {contactsAllowed && (
        <SettingItem
          label={t('sidebar.contacts', 'Contacts')}
          noBorder={!filesAllowed}
        >
          <ToggleSwitch
            checked={showContactsTab}
            onChange={(v) => update('showContactsTab', v)}
            accessibilityLabel={t('sidebar.contacts', 'Contacts')}
          />
        </SettingItem>
      )}
      {filesAllowed && (
        <SettingItem
          label={t('sidebar.files', 'Files')}
          noBorder
        >
          <ToggleSwitch
            checked={showFilesTab}
            onChange={(v) => update('showFilesTab', v)}
            accessibilityLabel={t('sidebar.files', 'Files')}
          />
        </SettingItem>
      )}
    </SettingsSection>
    <SettingsSection title={t('settings.tabs.layout', 'Layout')} description={t('settings.layout.description', 'Tune the email list interactions for mobile.')}>
      <View style={{ gap: spacing.sm }}>
        <View style={styles.row}>
          <ArrowUpDown size={14} color={c.mutedForeground} />
          <Text style={styles.rowLabel}>{t('settings.message_list_order.title', 'Message list order')}</Text>
        </View>
        <Text style={styles.rowDescription}>
          {t('settings.message_list_order.description', 'Which messages come first in the list. Newest first is the tie-breaker within each group; the header toggle still flips oldest/newest.')}
        </Text>
        <RadioGroup
          value={preset === 'custom' ? 'chronological' : preset}
          onChange={(v) => setPreset(v as OrderPreset)}
          options={PRESET_OPTIONS}
        />
        {preset === 'tagged_first' && keywordDefs.length > 0 && (
          <View style={styles.slotRow}>
            <Text style={styles.slotLabel}>{t('settings.message_list_order.tag', 'Tag')}</Text>
            <Select
              value={orderTagId ?? ''}
              onChange={setOrderTag}
              options={keywordDefs.map((k) => ({ value: k.id, label: k.label }))}
            />
          </View>
        )}
        <Text style={styles.rowDescription}>
          {t('settings.message_list_order.scope', 'Apply to')}
        </Text>
        <RadioGroup
          value={messageListOrderScope}
          onChange={(v) => setScope(v as MessageListOrderScope)}
          options={SCOPE_OPTIONS}
        />
      </View>

      <View style={{ gap: spacing.sm, marginTop: spacing.lg }}>
        <View style={styles.row}>
          <PanelRight size={14} color={c.mutedForeground} />
          <Text style={styles.rowLabel}>{t('settings.layout.reading_pane.label', 'Reading pane')}</Text>
        </View>
        <Text style={styles.rowDescription}>
          {t(
            'settings.layout.reading_pane.description',
            'On a tablet or an open foldable, show the open message next to the mail list. This device only.',
          )}
        </Text>
        <RadioGroup
          value={readingPane}
          onChange={(v) => update('readingPane', v as ReadingPane)}
          options={READING_PANE_OPTIONS}
        />
      </View>

      <View style={{ marginTop: spacing.lg }}>
        <SettingItem
          label={t('settings.layout.show_folder_total_count', 'Show total message count on folders')}
          description={t('settings.layout.show_folder_total_count_description', 'Show the total next to the unread count in the folder list.')}
        >
          <ToggleSwitch checked={showFolderTotalCount} onChange={(v) => update('showFolderTotalCount', v)} />
        </SettingItem>
        <SettingItem
          label={t('settings.appearance.compact_shared_mailboxes.label', 'Compact shared mailboxes')}
          description={t('settings.appearance.compact_shared_mailboxes.description', 'Show each shared mailbox as one row that opens its inbox, with its folders below it. Empty ones such as Drafts or Trash are left out.')}
        >
          <ToggleSwitch checked={compactSharedMailboxes} onChange={(v) => update('compactSharedMailboxes', v)} />
        </SettingItem>
        <SettingItem
          label={t('settings.layout.show_avatars_in_junk', 'Show sender avatars in Junk')}
          description={t('settings.layout.show_avatars_in_junk_description', 'Load sender logos for messages in the Junk folder. Off keeps spam senders from being contacted.')}
        >
          <ToggleSwitch checked={showAvatarsInJunk} onChange={(v) => update('showAvatarsInJunk', v)} />
        </SettingItem>
        <SettingItem
          label={t('settings.layout.unified_cross_account', 'Unified views across accounts')}
          description={t('settings.layout.unified_cross_account_description', 'Combine every signed-in account in "All inboxes". Off keeps the unified views inside the active account and its shared folders.')}
          locked={unifiedCrossAccountLocked}
        >
          <ToggleSwitch checked={unifiedCrossAccount} onChange={(v) => update('unifiedCrossAccount', v)} />
        </SettingItem>
        <SettingItem
          label={t('settings.appearance.cross_unread.label_mobile', 'All unread')}
          description={t('settings.appearance.cross_unread.description', 'Show an Unread entry in the Unified Mailbox listing unread mail across the selected folders.')}
          locked={crossUnreadLocked}
        >
          <ToggleSwitch checked={enableCrossUnreadView} onChange={(v) => update('enableCrossUnreadView', v)} />
        </SettingItem>
        <SettingItem
          label={t('settings.appearance.cross_starred.label_mobile', 'All starred')}
          description={t('settings.appearance.cross_starred.description', 'Show a Starred entry in the Unified Mailbox listing flagged/starred mail across the selected folders.')}
          locked={crossStarredLocked}
        >
          <ToggleSwitch checked={enableCrossStarredView} onChange={(v) => update('enableCrossStarredView', v)} />
        </SettingItem>
        <SettingItem
          label={t('settings.appearance.cross_all.label_mobile', 'All mail')}
          description={t('settings.appearance.cross_all.description', 'Show an All mail entry in the Unified Mailbox listing all mail across the selected folders.')}
          noBorder
          locked={crossAllLocked}
        >
          <ToggleSwitch checked={enableCrossAllView} onChange={(v) => update('enableCrossAllView', v)} />
        </SettingItem>
      </View>

      <View style={{ gap: spacing.sm, marginTop: spacing.lg }}>
        <Text style={styles.rowLabel}>{t('settings.layout.swipe_mode.label', 'Swipe behavior')}</Text>
        <Text style={styles.rowDescription}>
          {t(
            'settings.layout.swipe_mode.description',
            'Pick instant (swipe past the threshold to fire the action) or reveal (swipe to expose an action band, then tap to confirm).',
          )}
        </Text>
        <RadioGroup
          value={swipeMode}
          onChange={(v) => setSwipeMode(v as SwipeMode)}
          options={SWIPE_MODE_OPTIONS}
        />
      </View>

      <View style={{ gap: spacing.sm, marginTop: spacing.lg }}>
        <View style={styles.row}>
          <ArrowRight size={14} color={c.mutedForeground} />
          <Text style={styles.rowLabel}>{t('settings.email_behavior.swipe_right_action.label_mobile', "Swipe right (left → right)")}</Text>
        </View>
        <Text style={styles.rowDescription}>
          {t('settings.email_behavior.swipe_right_action.description_mobile', "Action when you drag a row from its left edge towards the right.")}
        </Text>
        <RadioGroup
          value={swipeActionShown(swipeRightAction, archiveEnabled)}
          onChange={(v) => setSwipeRightAction(v as SwipeAction)}
          options={SWIPE_OPTIONS}
        />
      </View>

      <View style={{ gap: spacing.sm, marginTop: spacing.lg }}>
        <View style={styles.row}>
          <ArrowLeft size={14} color={c.mutedForeground} />
          <Text style={styles.rowLabel}>{t('settings.email_behavior.swipe_left_action.label_mobile', "Swipe left (right → left)")}</Text>
        </View>
        <Text style={styles.rowDescription}>
          {t('settings.email_behavior.swipe_left_action.description_mobile', "Action when you drag a row from its right edge towards the left.")}
        </Text>
        <RadioGroup
          value={swipeActionShown(swipeLeftAction, archiveEnabled)}
          onChange={(v) => setSwipeLeftAction(v as SwipeAction)}
          options={SWIPE_OPTIONS}
        />
      </View>

      <View style={{ gap: spacing.sm, marginTop: spacing.lg }}>
        <View style={styles.row}>
          <MoveVertical size={14} color={c.mutedForeground} />
          <Text style={styles.rowLabel}>{t('settings.layout.quick_actions.label', "Reader quick actions")}</Text>
        </View>
        <Text style={styles.rowDescription}>
          {t('settings.layout.quick_actions.description', "The three buttons shown between Prev/Next at the bottom of an open email. Defaults to Reply, Reply All and Forward.")}
        </Text>
        {bottomActions.map((action, index) => (
          <View key={index} style={styles.slotRow}>
            <Text style={styles.slotLabel}>{t('settings.layout.quick_actions.slot', 'Slot {n}', { n: index + 1 })}</Text>
            <Select
              value={action}
              onChange={(v) => setQuickActionSlot(index, v as QuickAction)}
              options={QUICK_ACTION_OPTIONS}
            />
          </View>
        ))}
        {relocated.length > 0 && (
          <Text style={styles.rowDescription}>
            {t(
              'settings.layout.quick_actions.relocated',
              '{count, plural, one {{actions} is moved to the top toolbar so you can still use it.} other {{actions} are moved to the top toolbar so you can still use them.}}',
              { count: relocated.length, actions: relocated.map((a) => QUICK_ACTION_LABELS[a]).join(', ') },
            )}
          </Text>
        )}
      </View>

    </SettingsSection>
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  rowLabel: { ...typography.bodyMedium, color: c.text },
  rowDescription: { ...typography.caption, color: c.mutedForeground },
  slotRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    marginTop: spacing.xs,
  },
  slotLabel: { ...typography.body, color: c.text },
});
}
