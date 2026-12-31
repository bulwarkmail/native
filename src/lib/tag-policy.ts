// What the organisation says about a login's tags: the policy of that login's
// own webmail, domain and groups, not necessarily the active login's.

import { jmapClient } from '../api/jmap-client';
import type { JMAPSession } from '../api/types';
import { isFeatureEnabled, resolvePolicy, type OrgPolicy } from './org-policy';
import { policyKeywordList } from './policy-keywords';
import { useAccountStore, type AccountEntry } from '../stores/account-store';
import { policySubjectFor, usePolicyStore } from '../stores/policy-store';
import type { KeywordDef } from '../stores/keywords-store';
import { getLoginSession, setTagPolicyProvider, type TagPolicy } from './tag-policy-provider';

export type { TagPolicy };

// One list per value: a new one each time would draw every tag again.
const lists = new Map<string, KeywordDef[] | null>();

function adminTagsOf(policy: OrgPolicy | null | undefined): KeywordDef[] | null {
  const source = policy?.defaults?.emailKeywords;
  if (source === undefined) return null;
  const key = JSON.stringify(source);
  let list = lists.get(key);
  if (list === undefined) {
    if (lists.size > 20) lists.clear();
    list = policyKeywordList(source);
    lists.set(key, list);
  }
  return list;
}

function hasGroupScopes(policy: OrgPolicy): boolean {
  return policy.scopes.some((scope) => (scope.match.groups ?? []).length > 0);
}

function sessionFor(account: AccountEntry): JMAPSession | null {
  if (
    jmapClient.serverUrl === account.serverUrl
    && jmapClient.username === account.username
    && jmapClient.currentSession !== null
  ) {
    return jmapClient.currentSession;
  }
  return getLoginSession(account.id);
}

function allowedIn(policy: OrgPolicy | null | undefined): boolean {
  if (!policy) return true;
  return isFeatureEnabled(policy, 'customKeywordsEnabled') && policy.restrictions.emailKeywords?.locked !== true;
}

type PolicySnapshot = ReturnType<typeof usePolicyStore.getState>;

/**
 * The tag policy of `loginId` (or the active account's effective policy when
 * omitted). Direct mail-server logins have no webmail and no org policy, so
 * they are immediately allowed and settled. Webmail logins wait until their
 * policy has answered (and until their session is available if group scopes
 * exist).
 */
export function tagPolicy(
  loginId?: string | null,
  policyState: PolicySnapshot = usePolicyStore.getState(),
  accounts: readonly AccountEntry[] = useAccountStore.getState().accounts,
): TagPolicy {
  if (!loginId) {
    return {
      allowed: allowedIn(policyState.effective),
      settled: true,
      adminTags: adminTagsOf(policyState.effective),
    };
  }
  const account = accounts.find((a) => a.id === loginId);
  if (!account) {
    if (loginId === policyState.accountId && policyState.effective) {
      return {
        allowed: allowedIn(policyState.effective),
        settled: true,
        adminTags: adminTagsOf(policyState.effective),
      };
    }
    return { allowed: true, settled: true, adminTags: null };
  }
  if (!account.webmailUrl) {
    return { allowed: true, settled: true, adminTags: null };
  }
  const cached = policyState.byAccount[loginId];
  const usable = cached && cached.webmailUrl === account.webmailUrl ? cached : null;
  if (!usable) {
    const missing = policyState.missingByAccount[loginId] === account.webmailUrl;
    return { allowed: true, settled: missing, adminTags: null };
  }
  const session = sessionFor(account);
  const effective = loginId === policyState.accountId && policyState.effective
    ? policyState.effective
    : resolvePolicy(usable.policy, policySubjectFor(account, session));
  const waitingForGroups = hasGroupScopes(usable.policy) && !session;
  return {
    allowed: allowedIn(effective),
    settled: !waitingForGroups,
    adminTags: adminTagsOf(effective),
    ...(waitingForGroups ? { needsSession: true } : {}),
  };
}

setTagPolicyProvider((loginId) => tagPolicy(loginId));
