import { Alert } from 'react-native';
import { clientCertAliasFor, clientCertLabel, type ClientCert } from './client-cert';

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string;

/**
 * Asks before a pick for `url` replaces the certificate of another server,
 * which stops getting it: the device keeps one. True when nothing is replaced.
 */
export function mayReplaceClientCert(cert: ClientCert | null, url: string, t: Translate): Promise<boolean> {
  if (!cert || clientCertAliasFor(cert, url)) return Promise.resolve(true);
  return new Promise((resolve) => {
    Alert.alert(
      t('settings.security.client_cert.title', 'TLS client certificate'),
      t('settings.security.client_cert.active', 'Active: {alias}', { alias: clientCertLabel(cert) }),
      [
        { text: t('common.cancel', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
        { text: t('settings.security.client_cert.choose_another', 'Choose another'), onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}
