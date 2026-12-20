import React from 'react';
import { View, Text, StyleSheet, Pressable } from 'react-native';
import { Check, UsersGroup } from '../icons';
import type { ContactCard } from '../../api/types';
import {
  getContactDisplayName,
  getContactPrimaryEmail,
  getContactPhotoRef,
  getPrimaryOrg,
  isGroup,
} from '../../lib/contact-utils';
import SenderAvatar from '../SenderAvatar';
import ContactPhoto from './ContactPhoto';
import { spacing, radius, typography, componentSizes, type ThemePalette } from '../../theme/tokens';
import { useColors } from '../../theme/colors';
import { useLocaleStore } from '../../stores/locale-store';

interface ContactListRowProps {
  contact: ContactCard;
  onPress?: () => void;
  onLongPress?: () => void;
  onToggleSelect?: () => void;
  selected?: boolean;
  /** The contact open in the detail pane of a split view. */
  active?: boolean;
  selectionMode?: boolean;
  secondaryText?: string;
}

export default function ContactListRow({
  contact,
  onPress,
  onLongPress,
  onToggleSelect,
  selected,
  active = false,
  selectionMode,
  secondaryText,
}: ContactListRowProps) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const name = getContactDisplayName(contact) || t('contacts.unnamed', 'Unnamed');
  const email = getContactPrimaryEmail(contact);
  const org = getPrimaryOrg(contact);
  const photo = getContactPhotoRef(contact);
  const group = isGroup(contact);

  const subtitle = secondaryText ?? (email || org);
  // Also what a photo shows while it downloads (Stalwart 1.0 blobs) or when
  // it can't be loaded. The card's own photo is the only one it may show.
  const fallbackAvatar = group ? (
    <View style={styles.groupAvatar}>
      <UsersGroup size={18} color={c.primary} />
    </View>
  ) : (
    <SenderAvatar name={name} email={email} size={componentSizes.avatarMd} photo={null} />
  );

  const avatar = selected ? (
    <View style={styles.selectedAvatar}>
      <Check size={18} color={c.primaryForeground} />
    </View>
  ) : photo ? (
    <ContactPhoto photo={photo} style={styles.avatarImage} fallback={fallbackAvatar} />
  ) : fallbackAvatar;

  const info = (
    <>
      <Text style={styles.name} numberOfLines={1}>{name}</Text>
      {!!subtitle && (
        <Text style={styles.subtitle} numberOfLines={1}>{subtitle}</Text>
      )}
    </>
  );

  if (onToggleSelect) {
    return (
      <View
        style={[
          styles.rowSplit,
          active && styles.rowActive,
          selected && styles.rowSelected,
        ]}
      >
        <Pressable
          onPress={onToggleSelect}
          hitSlop={6}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: !!selected }}
          accessibilityLabel={selected
            ? t('contacts.deselect_contact', 'Deselect {name}', { name })
            : t('contacts.select_contact', 'Select {name}', { name })}
          style={styles.avatarTap}
        >
          {avatar}
        </Pressable>
        <Pressable
          onPress={onPress}
          onLongPress={onLongPress}
          accessibilityRole={selectionMode ? 'checkbox' : 'button'}
          accessibilityState={selectionMode ? { checked: !!selected } : undefined}
          style={({ pressed }) => [styles.infoBtn, pressed && styles.rowPressed]}
        >
          {info}
        </Pressable>
      </View>
    );
  }

  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      accessibilityRole={selectionMode ? 'checkbox' : 'button'}
      accessibilityState={selectionMode ? { checked: !!selected } : undefined}
      style={({ pressed }) => [
        styles.row,
        pressed && styles.rowPressed,
        active && styles.rowActive,
        selected && styles.rowSelected,
      ]}
    >
      {avatar}
      <View style={styles.info}>{info}</View>
    </Pressable>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.md,
  },
  rowSplit: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: spacing.lg,
    gap: spacing.md,
  },
  avatarTap: {
    paddingVertical: spacing.md,
  },
  infoBtn: {
    flex: 1,
    minWidth: 0,
    paddingVertical: spacing.md,
    paddingRight: spacing.lg,
  },
  rowPressed: { backgroundColor: c.surfaceHover },
  rowSelected: { backgroundColor: c.selection },
  // Same as the open message in the mail list (webmail bg-selection + bar).
  rowActive: {
    backgroundColor: c.selection,
    borderLeftWidth: 2,
    borderLeftColor: c.primary,
    paddingLeft: spacing.lg - 2,
  },
  selectedAvatar: {
    width: componentSizes.avatarMd,
    height: componentSizes.avatarMd,
    borderRadius: componentSizes.avatarMd / 2,
    backgroundColor: c.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarImage: {
    width: componentSizes.avatarMd,
    height: componentSizes.avatarMd,
    borderRadius: componentSizes.avatarMd / 2,
    backgroundColor: c.surface,
  },
  groupAvatar: {
    width: componentSizes.avatarMd,
    height: componentSizes.avatarMd,
    borderRadius: componentSizes.avatarMd / 2,
    backgroundColor: c.primaryBg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  info: { flex: 1, minWidth: 0 },
  name: { ...typography.bodyMedium, color: c.text },
  subtitle: { ...typography.caption, color: c.textMuted, marginTop: 1 },
  });
}
