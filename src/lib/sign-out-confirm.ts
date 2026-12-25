import { Alert } from 'react-native';
import type { UnsentWork } from './unsent-work';

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string;

/** The dialog's text, with what goes that never reached the server. */
export function withUnsentWarning(t: Translate, message: string, unsent?: UnsentWork): string {
  const parts = [message];
  if (unsent?.messages) {
    parts.push(t(
      'offline.signout.message',
      "{count, plural, one {# message hasn't been sent.} other {# messages haven't been sent.}} Signing out deletes them.",
      { count: unsent.messages },
    ));
  }
  if (unsent?.changes) {
    parts.push(t(
      'offlineStorage.unsent_changes',
      "{count, plural, one {# change that hasn't reached the server is lost.} other {# changes that haven't reached the server are lost.}}",
      { count: unsent.changes },
    ));
  }
  return parts.join('\n\n');
}

/**
 * Asks before signing out: it drops the account's cached mail and push
 * registration on this device, and a stray tap in the account menu or at the
 * end of Settings did it straight away. `unsent` (lib/unsent-work) is what
 * signing out deletes that never reached the server; the dialog says so.
 */
export function confirmSignOut(
  t: Translate,
  { account, all = false, unsent }: { account?: string; all?: boolean; unsent?: UnsentWork },
  onConfirm: () => void,
): void {
  const title = all
    ? t('sidebar.sign_out_all_confirm_title', 'Sign out of all accounts?')
    : account
      ? t('sidebar.sign_out_confirm_title_account', 'Sign out of {account}?', { account })
      : t('sidebar.sign_out_confirm_title', 'Sign out?');
  const message = all
    ? t('sidebar.sign_out_all_confirm_message', 'Every account is removed from this device. You can sign in again at any time.')
    : t('sidebar.sign_out_confirm_message', 'The account is removed from this device. You can sign in again at any time.');
  Alert.alert(title, withUnsentWarning(t, message, unsent), [
    { text: t('common.cancel', 'Cancel'), style: 'cancel' },
    {
      text: all ? t('sidebar.sign_out_all', 'Sign out of all accounts') : t('sidebar.sign_out', 'Sign out'),
      style: 'destructive',
      onPress: onConfirm,
    },
  ]);
}
