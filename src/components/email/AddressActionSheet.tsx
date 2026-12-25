import React from 'react';
import { Alert } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import * as Clipboard from 'expo-clipboard';
import { Copy, Search, UserRound, UserRoundPlus, Mail } from '../icons';
import type { EmailAddress } from '../../api/types';
import type { RootStackParamList } from '../../navigation/types';
import { useContactsStore } from '../../stores/contacts-store';
import { setPendingSenderSearch } from '../../navigation/pending-mail-search';
import { useLocaleStore } from '../../stores/locale-store';
import { shownName } from '../../lib/bidi';
import { useColors } from '../../theme/colors';
import { ActionSheet, type ActionSheetItem } from './ActionSheet';

type Nav = NativeStackNavigationProp<RootStackParamList>;

interface Props {
  address: EmailAddress | null;
  onClose: () => void;
}

/**
 * Tap sheet for a sender/recipient: copy the address, start a message to it,
 * open the matching contact or add one, find the mail from it (the
 * webmail's RecipientPopover and address-context-menu.tsx).
 */
export function AddressActionSheet({ address, onClose }: Props) {
  const c = useColors();
  const t = useLocaleStore((s) => s.t);
  const navigation = useNavigation<Nav>();
  const findContactByEmail = useContactsStore((s) => s.findContactByEmail);

  const email = address?.email ?? '';
  const name = shownName(address);
  const contact = React.useMemo(() => (email ? findContactByEmail(email) : undefined), [email, findContactByEmail]);

  const items: ActionSheetItem[] = [
    {
      key: 'copy',
      label: t('email_viewer.address_actions.copy', 'Copy address'),
      icon: <Copy size={18} color={c.textSecondary} />,
      onPress: () => {
        onClose();
        void Clipboard.setStringAsync(email).catch(() => {
          Alert.alert(t('common.error', 'Error'), t('email_viewer.address_actions.copy_failed', 'Could not copy the address.'));
        });
      },
    },
    {
      key: 'compose',
      label: t('email_viewer.address_actions.compose', 'New message'),
      icon: <Mail size={18} color={c.textSecondary} />,
      onPress: () => {
        onClose();
        navigation.navigate('Compose', { prefillTo: [{ email, name: name || undefined }] });
      },
    },
    contact
      ? {
          key: 'contact',
          label: t('email_viewer.view_contact', 'View contact'),
          icon: <UserRound size={18} color={c.textSecondary} />,
          onPress: () => {
            onClose();
            navigation.navigate('ContactDetail', { contactId: contact.id });
          },
        }
      : {
          key: 'add',
          label: t('email_viewer.address_actions.add_contact', 'Add to contacts'),
          icon: <UserRoundPlus size={18} color={c.textSecondary} />,
          onPress: () => {
            onClose();
            navigation.navigate('ContactForm', { prefill: { email, name: name || undefined } });
          },
        },
    {
      key: 'find',
      label: t('context_menu.find_emails_from', 'Find emails from {name}', { name: name || email }),
      icon: <Search size={18} color={c.textSecondary} />,
      onPress: () => {
        onClose();
        setPendingSenderSearch(email);
        navigation.navigate('MainTabs', { screen: 'Mail' } as never);
      },
    },
  ];

  return (
    <ActionSheet
      visible={!!address}
      title={name || email}
      subtitle={name ? email : undefined}
      items={items}
      onClose={onClose}
    />
  );
}
