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
import { useKeywordsStore } from './keywords-store';
import { activeTagsLogin, onOwnTagsRefused } from './keywords-state';
import { clearOwnTagsAuthRefusal, setOwnTagsSessionConfirmedProvider } from './own-tags-client';
import {
  clearOwnTagsLastRead,
  dropUnsentOwnTags,
  handleOwnTagsMailboxStateChange,
  loadOwnTags,
  loginsWithUnsentOwnTags,
} from './shared-tags-store';
import { moveDeviceList, refreshVisibleOwnTags } from './own-tags';
import { useLocaleStore } from './locale-store';
import { useNetworkStore } from './network-store';
import { usePolicyStore } from './policy-store';
import { toast } from './toast-store';

// A cold start from a cached session leaves `auth.session === null` until
// `checkServerChange` confirms the server: keep showing cached tags, do not
// send or move anything before that confirmation.
setOwnTagsSessionConfirmedProvider((loginId) => {
  const auth = useAuthStore.getState();
  if (auth.activeAccountId === loginId && auth.isAuthenticated) return auth.session !== null;
  return true;
});

/** What waited for policy, sign-in, hydration or connectivity moves forward. */
function runGoOn(options?: { force?: boolean; openSide?: boolean }): void {
  refreshVisibleOwnTags();
  const active = activeTagsLogin();
  const loaded = new Set<string>();
  if (active) {
    loaded.add(active);
    void loadOwnTags(active, { force: options?.force });
  }

  for (const login of loginsWithUnsentOwnTags()) {
    const { allowed, settled } = tagPolicy(login);
    if (settled && !allowed) {
      // Made before it was known that the organisation sets the tags.
      dropUnsentOwnTags(login);
      continue;
    }
    const openSide = options?.openSide ?? login !== active;
    if (!loaded.has(login)) {
      loaded.add(login);
      void loadOwnTags(login, { force: options?.force, openSide });
    }
  }
  moveDeviceList();
}

/**
 * Starts syncing each signed-in login's own tags with its account. Returns the
 * stop function. Called from App.tsx while authenticated.
 */
export function startOwnTagsSync(): () => void {
  let stopped = false;
  let pendingGoOn: { force?: boolean; openSide?: boolean } | null = null;

  const goOn = (options?: { force?: boolean; openSide?: boolean }): void => {
    if (stopped) return;
    if (!useKeywordsStore.getState().hydrated) {
      pendingGoOn = {
        force: Boolean(pendingGoOn?.force || options?.force),
        openSide: Boolean(pendingGoOn?.openSide || options?.openSide),
      };
      return;
    }
    runGoOn(options);
  };

  void useKeywordsStore.getState().hydrate().then(() => {
    if (stopped) return;
    const opts = pendingGoOn ?? undefined;
    pendingGoOn = null;
    goOn(opts);
  });

  const stopRefused = onOwnTagsRefused(() => {
    const t = useLocaleStore.getState().t;
    toast.error(t('settings.keywords.too_many', 'There are too many tags. Delete some before adding more.'));
  });

  const stopAuth = useAuthStore.subscribe((state, prev) => {
    if (state.activeAccountId && state.session !== null && (state.session !== prev.session || state.activeAccountId !== prev.activeAccountId)) {
      clearOwnTagsAuthRefusal(state.activeAccountId);
    }
    if (state.activeAccountId !== prev.activeAccountId || state.session !== prev.session) {
      goOn();
    }
  });

  const stopAccounts = useAccountStore.subscribe((state, prev) => {
    if (state.accounts !== prev.accounts) {
      const prevById = new Map(prev.accounts.map((a) => [a.id, a]));
      for (const acc of state.accounts) {
        const before = prevById.get(acc.id);
        if (!before || before.lastLoginAt !== acc.lastLoginAt || (before.needsSignIn && !acc.needsSignIn)) {
          clearOwnTagsAuthRefusal(acc.id);
        }
      }
    }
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
    stopped = true;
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
