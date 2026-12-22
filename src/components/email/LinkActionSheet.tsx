import React from 'react';
import { Alert, Share as SystemShare, StyleSheet, Text } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Copy, ExternalLink, FileText, Mail, Phone, Share } from '../icons';
import type { MailLink } from '../../lib/mail-link';
import { useLocaleStore } from '../../stores/locale-store';
import { useColors } from '../../theme/colors';
import { spacing, typography } from '../../theme/tokens';
import { ActionSheet, type ActionSheetItem } from './ActionSheet';

interface Props {
  link: MailLink | null;
  onClose: () => void;
  /** What a tap on the link does. */
  onOpen: (url: string) => void;
}

/** Long press on a link in a message (#250): its whole address, and what to do with it. */
export function LinkActionSheet({ link, onClose, onOpen }: Props) {
  const c = useColors();
  const t = useLocaleStore((s) => s.t);
  // Kept while the sheet slides out.
  const last = React.useRef<MailLink | null>(null);
  if (link) last.current = link;
  const shown = link ?? last.current;

  const copy = (value: string) => {
    onClose();
    void Clipboard.setStringAsync(value).catch(() => {
      Alert.alert(t('common.error', 'Error'), t('email_viewer.address_actions.copy_failed', 'Could not copy the address.'));
    });
  };

  const items: ActionSheetItem[] = [];
  if (shown) {
    const { kind, url, address, text } = shown;
    items.push({
      key: 'open',
      label: kind === 'mail'
        ? t('email_viewer.address_actions.compose', 'New message')
        : kind === 'phone' && /^tel:/i.test(url)
          ? t('contacts.context_menu.call', 'Call')
          : t('desktopUi.context.open_link', 'Open link'),
      icon: kind === 'mail'
        ? <Mail size={18} color={c.textSecondary} />
        : kind === 'phone' ? <Phone size={18} color={c.textSecondary} /> : <ExternalLink size={18} color={c.textSecondary} />,
      onPress: () => { onClose(); onOpen(url); },
    });
    if (kind === 'web') {
      items.push({
        key: 'share',
        label: t('email_viewer.link_actions.share', 'Share link'),
        icon: <Share size={18} color={c.textSecondary} />,
        onPress: () => {
          onClose();
          void SystemShare.share({ message: url }).catch(() => undefined);
        },
      });
    }
    items.push({
      key: 'copy',
      label: kind === 'mail'
        ? t('email_viewer.address_actions.copy', 'Copy address')
        : kind === 'phone'
          ? t('contacts.detail.copy_phone', 'Copy phone number')
          : t('desktopUi.context.copy_link', 'Copy link'),
      icon: <Copy size={18} color={c.textSecondary} />,
      onPress: () => copy(address),
    });
    if (text) {
      items.push({
        key: 'copy-text',
        label: t('email_viewer.link_actions.copy_text', 'Copy text'),
        icon: <FileText size={18} color={c.textSecondary} />,
        onPress: () => copy(text),
      });
    }
  }

  const title = shown ? shown.text ?? shown.address : '';
  return (
    <ActionSheet visible={!!link} title={title} items={items} onClose={onClose}>
      {shown && title !== shown.address ? (
        // In full: the text of a link can name another address than it opens.
        <Text style={[styles.address, { color: c.textSecondary }]} numberOfLines={8} selectable testID="link-address">
          {shown.address}
        </Text>
      ) : null}
    </ActionSheet>
  );
}

const styles = StyleSheet.create({
  address: { ...typography.caption, paddingHorizontal: spacing.lg, paddingTop: spacing.md },
});
