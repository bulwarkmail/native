import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Mail } from './icons';

import EmailThreadScreen from '../screens/EmailThreadScreen';
import type { RootStackParamList } from '../navigation/types';
import type { PaneMessage, PanePage, ThreadParams } from '../lib/use-message-pane';
import { useLocaleStore } from '../stores/locale-store';
import { useColors } from '../theme/colors';
import { spacing, typography, type ThemePalette } from '../theme/tokens';

interface Props {
  message: PaneMessage | null;
  /** The screen's stack navigation; the viewer gets a copy that keeps it in the pane. */
  navigation: Pick<NativeStackNavigationProp<RootStackParamList>, 'navigate'>;
  /** The message left the list (deleted, archived, moved, marked spam). */
  onRemoved: (emailId?: string, alsoRemoved?: string[]) => void;
  /** The viewer opened another message (`useMessagePane().replace`). */
  onReplace: (params: ThreadParams) => void;
  /** The pager moved to another message. */
  onActiveChange: (emailId: string, threadId?: string) => void;
  onFollow: (page: PanePage) => void;
  onCompose: () => void;
  onClose: () => void;
  onMarkedUnread?: (emailId: string) => (() => void) | undefined;
}

/**
 * The detail side of a list on a wide window: the message viewer, or a
 * placeholder while nothing is open. The same viewer screen runs here with a
 * navigation that keeps it in the pane: `goBack` means "this message is
 * done", another message replaces it, and other routes go to the stack.
 */
export default function MessagePane({ message, navigation, onRemoved, onReplace, onActiveChange, onFollow, onCompose, onClose, onMarkedUnread }: Props) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);

  const onRemovedRef = React.useRef(onRemoved);
  onRemovedRef.current = onRemoved;
  const onReplaceRef = React.useRef(onReplace);
  onReplaceRef.current = onReplace;
  const onActiveChangeRef = React.useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;
  const onFollowRef = React.useRef(onFollow);
  onFollowRef.current = onFollow;
  const onComposeRef = React.useRef(onCompose);
  onComposeRef.current = onCompose;
  const activeEmailIdRef = React.useRef<string | undefined>(message?.params.emailId);
  const lastParamsRef = React.useRef<ThreadParams | undefined>(message?.params);
  if (lastParamsRef.current !== message?.params) {
    lastParamsRef.current = message?.params;
    activeEmailIdRef.current = message?.params.emailId;
  }
  const handleActiveChange = React.useCallback((emailId: string, threadId?: string) => {
    activeEmailIdRef.current = emailId;
    onFollowRef.current({ emailId, threadId });
    onActiveChangeRef.current(emailId, threadId);
  }, []);
  const handleRemovedMessages = React.useCallback((emailIds: string[]) => {
    onRemovedRef.current(emailIds[0], emailIds.slice(1));
  }, []);
  const paneNavigation = React.useMemo(() => ({
    ...navigation,
    goBack: () => onRemovedRef.current(activeEmailIdRef.current),
    navigate: (...args: unknown[]) => {
      const [name, params] = args as [unknown, ThreadParams | undefined];
      if (name === 'EmailThread' && params) {
        onReplaceRef.current(params);
        return;
      }
      if (name === 'Compose') onComposeRef.current();
      (navigation.navigate as (...a: unknown[]) => void)(...args);
    },
  }), [navigation]);

  if (message) {
    return (
      <EmailThreadScreen
        route={{ key: 'mail-pane', name: 'EmailThread', params: message.params }}
        navigation={paneNavigation as unknown as React.ComponentProps<typeof EmailThreadScreen>['navigation']}
        embedded
        onActiveChange={handleActiveChange}
        onLeaveToList={onClose}
        onMarkedUnread={onMarkedUnread}
        onRemovedMessages={handleRemovedMessages}
      />
    );
  }
  return (
    <View style={styles.empty}>
      <Mail size={40} color={c.textMuted} />
      <Text style={styles.emptyTitle}>{t('email_viewer.no_email_selected', 'No email selected')}</Text>
      <Text style={styles.emptyText}>
        {t('email_viewer.no_email_description', 'Select an email from the list to view it here')}
      </Text>
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm, padding: spacing.xl },
    emptyTitle: { ...typography.bodySemibold, color: c.text, marginTop: spacing.sm },
    emptyText: { ...typography.body, color: c.textMuted, textAlign: 'center' },
  });
}
