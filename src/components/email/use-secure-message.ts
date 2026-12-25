import React from 'react';
import type { Email } from '../../api/types';
import { fetchBlobBytes } from '../../lib/email-export';
import { secureKindHint, openSecureMessage, type SecureKeyAccess, type SecureResult } from '../../lib/crypto/secure-message';
import {
  unlockedPgpKeys, ownKeys, allPgpPublicKeys, isUnlocked, unlockedSmimeKey, onUnlockChange, trustsCertificate,
  unlockIfUnprotected,
} from '../../lib/crypto/keyring';
import { base64Decode } from '../../lib/crypto/mime';
import { usePolicyFeature } from '../../stores/policy-store';
import type { PgpKeyRecord, SmimeCertRecord } from '../../stores/crypto-keys-store';

/** The key store as the reader sees it (src/lib/crypto/keyring.ts). */
export function keyringAccess(): SecureKeyAccess {
  return {
    pgpDecryptionKeys: unlockedPgpKeys,
    pgpOwnKeys: () => (ownKeys('pgp') as PgpKeyRecord[]).map((k) => ({ id: k.id, publicKeyArmored: k.publicKeyArmored, unlocked: isUnlocked(k) })),
    pgpPublicKeys: allPgpPublicKeys,
    smimeKeys: () => (ownKeys('smime') as SmimeCertRecord[]).map((k) => ({ id: k.id, certificate: base64Decode(k.certificate), pkcs8: unlockedSmimeKey(k.id)?.pkcs8 })),
    trustsCertificate,
  };
}

const MAX_RAW_BYTES = 25 * 1024 * 1024;

// Results by message, so paging back to a message doesn't decrypt it again.
// Dropped whenever a key is unlocked or locked.
const cache = new Map<string, SecureResult | null>();
onUnlockChange(() => cache.clear());

// The subject a decrypted message protects (RFC 9788), by message, for the
// reader's subject line, which sits above the body that decrypts it.
const protectedSubjects = new Map<string, string>();
const subjectListeners = new Set<() => void>();

function rememberProtectedSubject(emailKey: string, result: SecureResult | null): void {
  const subject = result?.protectedHeaders?.subject;
  if (!subject || protectedSubjects.get(emailKey) === subject) return;
  protectedSubjects.set(emailKey, subject);
  subjectListeners.forEach((l) => l());
}

/**
 * The subject the message's encrypted part carries, once the reader has
 * decrypted it, where the outer one may read `[...]`; null before that or
 * without header protection.
 */
export function useProtectedSubject(email: Pick<Email, 'id' | 'blobId'> | null | undefined): string | null {
  const key = email ? `${email.id}:${email.blobId ?? ''}` : '';
  const subscribe = React.useCallback((onChange: () => void) => {
    subjectListeners.add(onChange);
    return () => { subjectListeners.delete(onChange); };
  }, []);
  return React.useSyncExternalStore(subscribe, () => (key ? protectedSubjects.get(key) ?? null : null));
}

/** Why a PGP or S/MIME message was not decrypted or verified at all. */
export type SecureMessageProblem =
  | { kind: 'too-large'; maxBytes: number }
  | { kind: 'download' }
  | { kind: 'failed'; reason: string };

export interface SecureMessageState {
  loading: boolean;
  result: SecureResult | null;
  problem?: SecureMessageProblem;
  /** Try again; for a problem that may pass. */
  retry?: () => void;
}

const IDLE: SecureMessageState = { loading: false, result: null };
const TOO_LARGE: SecureMessageState = { ...IDLE, problem: { kind: 'too-large', maxBytes: MAX_RAW_BYTES } };

/**
 * Decrypt / verify a PGP or S/MIME message for the reader (#58): the
 * plugins' onRenderEmailBody. Only messages whose structure or text hint at
 * PGP or S/MIME are downloaded (the raw message, by its blobId).
 */
export function useSecureMessage(email: Email, jmapAccountId?: string): SecureMessageState {
  const smimeAllowed = usePolicyFeature('smimeEnabled');
  const hint = React.useMemo(() => secureKindHint(email), [email]);
  const wanted = !!hint && !!email.blobId && (hint === 'pgp' || smimeAllowed);
  const tooLarge = wanted && (email.size ?? 0) > MAX_RAW_BYTES;
  const enabled = wanted && !tooLarge;
  // A message from the list cache comes without its structure, which the
  // status depends on.
  const cacheKey = `${jmapAccountId ?? ''}:${email.id}:${email.blobId}${email.bodyStructure ? '' : ':listed'}`;
  const [state, setState] = React.useState<SecureMessageState>(() => (enabled && cache.has(cacheKey) ? { loading: false, result: cache.get(cacheKey)! } : enabled ? { loading: true, result: null } : tooLarge ? TOO_LARGE : IDLE));
  const [generation, setGeneration] = React.useState(0);

  React.useEffect(() => onUnlockChange(() => setGeneration((n) => n + 1)), []);

  React.useEffect(() => {
    if (!enabled) {
      setState(tooLarge ? TOO_LARGE : IDLE);
      return;
    }
    if (cache.has(cacheKey)) {
      setState({ loading: false, result: cache.get(cacheKey)! });
      return;
    }
    let cancelled = false;
    setState((s) => (s.result ? s : { loading: true, result: null }));
    const report = (problem: SecureMessageProblem, err: unknown) => {
      console.warn('[reader] secure message failed', err);
      if (!cancelled) setState({ ...IDLE, problem, retry: () => setGeneration((n) => n + 1) });
    };
    void (async () => {
      let raw: Uint8Array;
      try {
        raw = await fetchBlobBytes(email.blobId!, 'message.eml', 'message/rfc822', jmapAccountId);
      } catch (err) {
        report({ kind: 'download' }, err);
        return;
      }
      try {
        // A key without a passphrase unlocks without asking.
        for (const k of ownKeys('pgp')) await unlockIfUnprotected(k).catch(() => false);
        let result = await openSecureMessage(raw, email.from?.[0]?.email, keyringAccess(), email.receivedAt, email.bodyStructure);
        if (result?.status.kind === 'smime' && !smimeAllowed) result = null;
        if (cancelled) return;
        cache.set(cacheKey, result);
        rememberProtectedSubject(`${email.id}:${email.blobId ?? ''}`, result);
        setState({ loading: false, result });
      } catch (err) {
        report({ kind: 'failed', reason: err instanceof Error ? err.message : String(err) }, err);
      }
    })();
    return () => { cancelled = true; };
  }, [enabled, tooLarge, cacheKey, email.blobId, email.from, email.bodyStructure, jmapAccountId, smimeAllowed, generation]);

  return state;
}
