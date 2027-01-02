import { useAccountStore } from '../stores/account-store';
import { useOfflineCacheStore } from '../stores/offline-cache-store';
import { usePolicyStore } from '../stores/policy-store';
import { refreshVisibleOwnTags, useKeywordsStore } from '../stores/keywords-store';
import { devicesForAccount } from './device-policy';
import { policyKeywordList } from './policy-keywords';
import { directoryRulesOf, setDirectoryRulesProvider } from './directory-scope';
import { sweepRefusedAccounts } from './refused-accounts';

// What the organisation policy does by itself, beyond the settings rules
// the policy store applies. Loading lib/device-policy.ts sets the device
// rules the download guards and the offline sync read. Started once, from
// startPolicySync.

/**
 * An account whose organisation forbids offline mail keeps none: what it
 * kept before goes (webmail: noOffline wipes the local store).
 */
export function dropForbiddenOfflineMail(): void {
  for (const { id } of useAccountStore.getState().accounts) {
    if (devicesForAccount(id).noOffline) void useOfflineCacheStore.getState().clearAccount(id);
  }
}

/**
 * The admin's default tags (`defaults.emailKeywords`) of the active
 * account's policy, for users who haven't chosen their own; the built-in
 * tags again when the policy stops setting them.
 */
export function applyPolicyDefaultTags(): void {
  const effective = usePolicyStore.getState().effective;
  useKeywordsStore.getState().applyPolicyDefault(policyKeywordList(effective?.defaults.emailKeywords));
  refreshVisibleOwnTags();
}

let started = false;

/** Start following the policy; returns the stop. */
export function startOrgPolicyEffects(): () => void {
  if (started) return () => undefined;
  started = true;
  const stops: Array<() => void> = [];

  // The directory rules every list of the server's accounts follows.
  setDirectoryRulesProvider(() => directoryRulesOf(usePolicyStore.getState().effective));
  stops.push(() => setDirectoryRulesProvider(null));

  const onPolicy = () => {
    dropForbiddenOfflineMail();
    applyPolicyDefaultTags();
    void sweepRefusedAccounts();
  };
  stops.push(usePolicyStore.subscribe((state, prev) => {
    if (state.byAccount !== prev.byAccount || state.effective !== prev.effective) onPolicy();
  }));
  // A refused account (needsSignIn) is noted, and its data goes after 30
  // days or when the organisation asks (lib/refused-accounts).
  stops.push(useAccountStore.subscribe((state, prev) => {
    if (state.accounts !== prev.accounts) void sweepRefusedAccounts();
  }));
  onPolicy();

  return () => {
    for (const stop of stops.splice(0)) stop();
    started = false;
  };
}
