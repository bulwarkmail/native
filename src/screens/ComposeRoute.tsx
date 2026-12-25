import React from 'react';
import { ActivityIndicator, Alert, View } from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { ComposeDraftContext, RootStackParamList } from '../navigation/types';
import { UnlockCancelledError, useUnlockKey } from '../components/crypto/use-unlock-key';
import { keyringAccess } from '../components/email/use-secure-message';
import { loginMovedFrom, uploadBytesForLogin } from '../lib/compose-login';
import { ownKeys, unlockIfUnprotected } from '../lib/crypto/keyring';
import { SealedKeyLockedError, SealedNoKeyError } from '../lib/crypto/sealed-draft';
import { fetchBlobBytes } from '../lib/email-export';
import { openEncryptedDraft } from '../lib/open-encrypted-draft';
import { useAccountStore } from '../stores/account-store';
import { useLocaleStore } from '../stores/locale-store';
import { useColors } from '../theme/colors';
import ComposeScreen from './ComposeScreen';

type Props = NativeStackScreenProps<RootStackParamList, 'Compose'>;

/** The composer; an encrypted draft is decrypted first, so that its ciphertext never gets into the text. */
export default function ComposeRoute(props: Props) {
  const draft = props.route.params?.draft;
  const [opened, setOpened] = React.useState<ComposeDraftContext | null>(null);
  const route = React.useMemo(
    () => (opened ? { ...props.route, params: { ...props.route.params, draft: opened } } : props.route),
    [props.route, opened],
  );
  if (!draft?.encrypted || opened) return <ComposeScreen {...props} route={route} />;
  return <DraftUnlocker draft={draft} onOpened={setOpened} onClose={() => props.navigation.goBack()} />;
}

function DraftUnlocker({ draft, onOpened, onClose }: {
  draft: ComposeDraftContext;
  onOpened: (draft: ComposeDraftContext) => void;
  onClose: () => void;
}) {
  const c = useColors();
  const t = useLocaleStore((s) => s.t);
  const { ask, dialog } = useUnlockKey();

  React.useEffect(() => {
    let closed = false;
    const owner = useAccountStore.getState().activeAccountId;
    const deps = {
      keys: keyringAccess(),
      fetchBlob: (blobId: string, name: string, type: string) => fetchBlobBytes(blobId, name, type, draft.jmapAccountId),
      upload: (bytes: Uint8Array, type: string) => uploadBytesForLogin(owner, bytes, type),
    };
    const open = async (): Promise<ComposeDraftContext> => {
      try {
        return await openEncryptedDraft(draft, deps);
      } catch (err) {
        if (!(err instanceof SealedKeyLockedError)) throw err;
        const record = ownKeys().find((k) => err.keyIds.includes(k.id));
        if (!record) throw err;
        if (!(await unlockIfUnprotected(record)) && !(await ask(record, t('encryption.unlock_read_reason', 'The message is encrypted to this key.')))) {
          throw new UnlockCancelledError();
        }
        return openEncryptedDraft(draft, deps);
      }
    };
    open().then((result) => {
      if (closed) return;
      if (loginMovedFrom(owner)) onClose();
      else onOpened(result);
    }, (err: unknown) => {
      if (closed) return;
      onClose();
      if (err instanceof UnlockCancelledError) return;
      Alert.alert(
        t('email_list.open_draft_failed', 'Could not open the draft.'),
        err instanceof SealedNoKeyError
          ? t('encryption.banner.no_key', 'Encrypted ({kind}) to a key that is not on this device.', { kind: err.mode === 'pgp' ? 'OpenPGP' : 'S/MIME' })
          : t('encryption.banner.failed', 'Could not decrypt: {reason}', { reason: err instanceof Error ? err.message : String(err) }),
      );
    });
    return () => { closed = true; };
    // The draft is decrypted once, when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: c.background }}>
      <ActivityIndicator color={c.primary} />
      {dialog}
    </View>
  );
}
