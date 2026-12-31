// Decouples keywords-store from policy-store/auth-store so tests and widgets
// that import keywords-store don't drag in auth-store's jmapClient listeners.
// lib/tag-policy.ts registers the real resolver on import.

import type { JMAPSession } from '../api/types';
import type { KeywordDef } from '../stores/keywords-store';

export interface TagPolicy {
  /** Whether people have tags of their own; else everyone sees the admin's. */
  allowed: boolean;
  /** Whether that is known for this login. Until then nothing of its account is read or written. */
  settled: boolean;
  /** The admin's own list, also what people start with; null for none. */
  adminTags: KeywordDef[] | null;
  /** Policy has group scopes and is waiting for this login's JMAP session. */
  needsSession?: boolean;
}

type Provider = (loginId?: string | null) => TagPolicy;
type SessionProvider = (loginId: string) => JMAPSession | null;

let provider: Provider | null = null;
let sessionProvider: SessionProvider | null = null;

export function setTagPolicyProvider(fn: Provider | null): void {
  provider = fn;
}

export function getTagPolicy(loginId?: string | null): TagPolicy | null {
  return provider ? provider(loginId) : null;
}

export function setLoginSessionProvider(fn: SessionProvider | null): void {
  sessionProvider = fn;
}

export function getLoginSession(loginId: string): JMAPSession | null {
  return sessionProvider ? sessionProvider(loginId) : null;
}
