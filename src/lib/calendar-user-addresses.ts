import React from 'react';
import { useAccountStore } from '../stores/account-store';
import { useSettingsStore } from '../stores/settings-store';
import { jmapClient } from '../api/jmap-client';
import { AccountSecurityForbiddenError, fetchPrincipal } from '../api/account-security';
import { collectUserCalendarAddresses } from './calendar-participants';
import { servedLoginOf } from './draft-login';

// Account aliases come from x:Account/get (Stalwart's principal object) and
// only change when an admin edits the account, so they're fetched once per
// login and JMAP account (its id repeats across servers) and remembered for
// the session, and only by a view that needs them. A refusal (no permission:
// only admins may read it) leaves the list at login address + identities;
// after any other failure the next view asks again.
const aliasCache = new Map<string, string[]>();
const aliasInFlight = new Map<string, Promise<void>>();
const aliasListeners = new Set<() => void>();

/** The login and account the client serves now, null while it serves none. */
function aliasKey(): string | null {
  return jmapClient.isConnected ? `${servedLoginOf(jmapClient) ?? ''}|${jmapClient.accountId}` : null;
}

function fetchAliases(key: string): void {
  if (aliasCache.has(key) || aliasInFlight.has(key)) return;
  const p: Promise<void> = fetchPrincipal()
    .then(
      (info): string[] | null => info.emails,
      (err: unknown) => (err instanceof AccountSecurityForbiddenError || (err instanceof Error && err.message === 'forbidden') ? [] : null),
    )
    .then((emails) => {
      // Replaced by a newer lookup after a reset.
      if (aliasInFlight.get(key) !== p) return;
      aliasInFlight.delete(key);
      if (!emails || aliasKey() !== key) return;
      aliasCache.set(key, emails);
      for (const l of aliasListeners) l();
    });
  aliasInFlight.set(key, p);
}

/** Test hook: forget cached aliases (also useful after re-login). */
export function resetUserCalendarAddressCache(): void {
  aliasCache.clear();
  aliasInFlight.clear();
}

/**
 * Every address the signed-in user can be addressed at for scheduling: the
 * login address, the sending identities and the account aliases. Used to
 * find "me" among an event's participants (RSVP), to detect alias-organized
 * events as the user's own, and as the organizer address of new invites.
 * `loadAliases: false` skips the alias lookup (a message that carries no
 * invitation).
 */
export function useUserCalendarAddresses(loadAliases = true): string[] {
  const activeEmail = useAccountStore((s) => s.getActiveAccount()?.email ?? null);
  const identities = useSettingsStore((s) => s.identities);
  const [, bump] = React.useReducer((n: number) => n + 1, 0);

  const key = aliasKey();
  React.useEffect(() => {
    if (!key || !loadAliases) return;
    if (aliasCache.has(key)) return;
    aliasListeners.add(bump);
    fetchAliases(key);
    return () => { aliasListeners.delete(bump); };
  }, [key, loadAliases]);

  const aliases = key ? aliasCache.get(key) ?? [] : [];
  return React.useMemo(
    () => collectUserCalendarAddresses(
      [activeEmail],
      identities.map((i) => i.email),
      aliases,
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeEmail, identities, aliases.join('|')],
  );
}
