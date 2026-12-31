// Lifecycle around a login's own tags (stores/keywords-store.ts):
// - Hydrates on start and loads the active login's own tags once its session
//   and organisation policy are settled.
// - Moves the device's list once into an account (Rule 8), or folds waiting
//   changes into the device list on a server without metadata (Rule 14).
// - Re-reads then sends when coming back to the foreground or back online.
// - Listens for Mailbox StateChange pushes on the own Inbox (throttled to at
//   most once a minute, skipping our own write's newState).
// - Shows a toast once when the account has no room for more tags.
// - Drops waiting changes when the organisation turns own tags off.

import { AppState } from 'react-native';
import { onStateChangeType } from '../lib/state-change-bus';
import { tagPolicy } from '../lib/tag-policy';
import { useAccountStore } from './account-store';
import { useAuthStore } from './auth-store';
import {
  activeTagsLogin,
  clearOwnTagsLastRead,
  dropUnsentOwnTags,
  flushOwnTags,
  handleOwnTagsMailboxStateChange,
  loadOwnTags,
  loginsWithUnsentOwnTags,
  moveDeviceList,
  onOwnTagsRefused,
  refreshVisibleOwnTags,
  useKeywordsStore,
} from './keywords-store';
import { useLocaleStore } from './locale-store';
import { useNetworkStore } from './network-store';
import { usePolicyStore } from './policy-store';
import { toast } from './toast-store';

/** What waited for policy, sign-in, hydration or connectivity moves forward. */
function goOn(options?: { force?: boolean; openSide?: boolean }): void {
  refreshVisibleOwnTags();
  const active = activeTagsLogin();
  if (active) void loadOwnTags(active, { force: options?.force });

  for (const login of loginsWithUnsentOwnTags()) {
    const { allowed, settled } = tagPolicy(login);
    if (settled && !allowed) {
      // Made before it was known that the organisation sets the tags.
      dropUnsentOwnTags(login);
      continue;
    }
    const openSide = options?.openSide ?? login !== active;
    void loadOwnTags(login, { force: options?.force, openSide });
    void flushOwnTags(login, { openSide });
  }
  moveDeviceList();
}

/**
 * Starts syncing each signed-in login's own tags with its account. Returns the
 * stop function. Called from App.tsx while authenticated.
 */
export function startOwnTagsSync(): () => void {
  void useKeywordsStore.getState().hydrate().then(() => goOn());

  const stopRefused = onOwnTagsRefused(() => {
    const t = useLocaleStore.getState().t;
    toast.error(t('settings.keywords.too_many', 'There are too many tags. Delete some before adding more.'));
  });

  const stopAuth = useAuthStore.subscribe((state, prev) => {
    if (state.activeAccountId !== prev.activeAccountId || state.session !== prev.session) {
      goOn();
    }
  });

  const stopAccounts = useAccountStore.subscribe((state, prev) => {
    if (state.activeAccountId !== prev.activeAccountId || state.accounts !== prev.accounts) {
      goOn();
    }
  });

  const stopPolicy = usePolicyStore.subscribe((state, prev) => {
    if (
      state.byAccount !== prev.byAccount
      || state.missingByAccount !== prev.missingByAccount
      || state.effective !== prev.effective
      || state.accountId !== prev.accountId
    ) {
      goOn();
    }
  });

  const stopKeywords = useKeywordsStore.subscribe((state, prev) => {
    const active = activeTagsLogin();
    if (
      state.hydrated !== prev.hydrated
      || (active && state.ownEntries[active] !== prev.ownEntries[active])
    ) {
      queueMicrotask(moveDeviceList);
    }
  });

  // Leaving foreground forgets cached reads; coming back reads, then sends.
  const appState = AppState.addEventListener('change', (next) => {
    if (next === 'active') goOn({ force: true, openSide: true });
    else clearOwnTagsLastRead();
  });

  // Going offline forgets cached reads; coming back online reads, then sends.
  const stopNetwork = useNetworkStore.subscribe((state, prev) => {
    if (!state.online) clearOwnTagsLastRead();
    else if (!prev.online) goOn({ force: true, openSide: true });
  });

  // Push notifications for Mailbox state changes on the active account's own Inbox.
  const stopMailbox = onStateChangeType('Mailbox', (jmapAccountId, state) => {
    handleOwnTagsMailboxStateChange(jmapAccountId, state);
  });

  return () => {
    stopRefused();
    stopAuth();
    stopAccounts();
    stopPolicy();
    stopKeywords();
    appState.remove();
    stopNetwork();
    stopMailbox();
  };
}
