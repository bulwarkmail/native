import React from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import SenderAvatar from './SenderAvatar';
import { HeaderMenuButton, screenHeaderRow } from './ScreenHeader';
import { Search, X } from './icons';
import { useHeaderBesideWindowControls } from '../lib/window-controls';
import { useAccountStore } from '../stores/account-store';
import { useAuthStore } from '../stores/auth-store';
import { useLocaleStore } from '../stores/locale-store';
import { useColors } from '../theme/colors';
import { componentSizes, radius, spacing, typography, type ThemePalette } from '../theme/tokens';

// The top of a mail list. A folder (EmailListScreen) and the unified views
// (UnifiedInboxScreen, "All mail") draw the same one (#259).

interface MailSearchPillProps {
  inputRef?: React.Ref<TextInput>;
  value: string;
  onChangeText: (value: string) => void;
  onSubmit: () => void;
  onClear: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  /** Focused with nothing typed: the button closes the search instead. */
  closable?: boolean;
  /** In the phone's header row, where `children` can follow the text. */
  compact?: boolean;
  children?: React.ReactNode;
}

export function MailSearchPill({
  inputRef, value, onChangeText, onSubmit, onClear, onFocus, onBlur, closable = false, compact = false, children,
}: MailSearchPillProps) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  return (
    <View style={[styles.pill, compact && styles.pillCompact]}>
      <Search size={16} color={c.textMuted} />
      <TextInput
        // No full-screen keyboard in landscape: it would hide the suggestions
        // and the text around the field.
        disableFullscreenUI
        ref={inputRef}
        style={styles.input}
        accessibilityLabel={t('advanced_search.search', 'Search')}
        placeholder={t('email_list.search_placeholder', 'Search mail...')}
        placeholderTextColor={c.textMuted}
        value={value}
        onChangeText={onChangeText}
        onFocus={onFocus}
        onBlur={onBlur}
        onSubmitEditing={onSubmit}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
      />
      {(value.length > 0 || closable) && (
        <Pressable
          onPress={onClear}
          hitSlop={8}
          style={styles.clear}
          accessibilityRole="button"
          // Named for what it does: on an empty field it closes the search.
          accessibilityLabel={value.length > 0 ? t('contacts.clear_search', 'Clear search') : t('common.close', 'Close')}
        >
          <X size={14} color={c.textMuted} />
        </Pressable>
      )}
      {children}
    </View>
  );
}

interface MailPhoneHeaderProps {
  sidebarDocked: boolean;
  /** Opens the folder drawer, with its account menu open from the avatar. */
  onOpenDrawer: (accountMenu: boolean) => void;
  /** The search pill. */
  children: React.ReactNode;
  /** One button between the search and the avatar. */
  action?: { icon: React.ReactNode; label: string; onPress: () => void; disabled?: boolean; testID?: string };
}

/** Menu, search, one action and the account in a single row. */
export function MailPhoneHeader({ sidebarDocked, onOpenDrawer, children, action }: MailPhoneHeaderProps) {
  const besideControls = useHeaderBesideWindowControls();
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const authAccountId = useAuthStore((s) => s.activeAccountId);
  const username = useAuthStore((s) => s.username) || '';
  const account = useAccountStore((s) => s.accounts.find((a) => a.id === (authAccountId ?? s.activeAccountId)));
  return (
    <View style={besideControls([styles.header, styles.phoneHeader, sidebarDocked && styles.withoutMenu])}>
      {!sidebarDocked && (
        <HeaderMenuButton
          onPress={() => onOpenDrawer(false)}
          accessibilityLabel={t('sidebar.mobile.toggle_menu', 'Toggle menu')}
        />
      )}
      {children}
      {action && (
        <Pressable
          onPress={action.onPress}
          disabled={action.disabled}
          style={styles.action}
          hitSlop={4}
          accessibilityRole="button"
          accessibilityLabel={action.label}
          testID={action.testID}
        >
          {action.icon}
        </Pressable>
      )}
      <Pressable
        onPress={() => onOpenDrawer(true)}
        style={styles.action}
        hitSlop={4}
        accessibilityRole="button"
        accessibilityLabel={t('settings.account.title', 'Account')}
      >
        <SenderAvatar
          name={account?.displayName || account?.email || username}
          email={account?.email || username}
          size={32}
          disableImages
        />
      </Pressable>
    </View>
  );
}

/** Which list this is, under the phone's header (the Inbox needs no name). */
export function MailListSubheader({ title }: { title: string }) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  return (
    <View style={styles.subheader}>
      <Text style={styles.subheaderText} numberOfLines={1}>{title}</Text>
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    header: { ...screenHeaderRow, borderBottomWidth: 1, borderBottomColor: c.border },
    phoneHeader: { paddingHorizontal: spacing.sm, gap: spacing.xs },
    // With the sidebar docked the row starts off the edge.
    withoutMenu: { paddingLeft: spacing.lg },
    action: {
      width: 40, height: 40,
      alignItems: 'center', justifyContent: 'center',
      borderRadius: radius.full,
    },
    pill: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      // A minimum, not a fixed height: at a larger system font the text used
      // to be cut off at the top.
      minHeight: componentSizes.inputHeight, // h-10 = 40px
      // Webmail mobile header: a filled pill, no border.
      backgroundColor: c.muted,
      borderRadius: radius.full,
      gap: spacing.sm,
    },
    pillCompact: { paddingRight: spacing.sm },
    // No lineHeight and no Android default padding on a TextInput: both clip
    // the text when the system font is scaled up.
    input: { flex: 1, fontSize: typography.body.fontSize, color: c.text, paddingVertical: 4 },
    clear: {
      width: 32,
      height: 32,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.full,
    },
    subheader: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
      backgroundColor: c.background,
    },
    subheaderText: { ...typography.bodyMedium, color: c.textSecondary },
  });
}
