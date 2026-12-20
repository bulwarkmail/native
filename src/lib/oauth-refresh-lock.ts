import { NativeModules, Platform } from 'react-native';

interface BulwarkFcmLockModule {
  acquireOAuthRefreshLease?: (credentialsKey: string, waitMs: number) => Promise<string | null>;
  releaseOAuthRefreshLease?: (credentialsKey: string, leaseId: string) => void;
}

const DEFAULT_WAIT_MS = 15_000;

/**
 * Serializes OAuth token refresh between JS and Android's native push fetcher
 * using a per-account native lease (#176). Falls back directly to `fn()` on iOS,
 * in unit tests, or if the native bridge method is unavailable.
 */
export async function withNativeRefreshLock<T>(
  credentialsKey: string,
  fn: () => Promise<T>,
  waitMs: number = DEFAULT_WAIT_MS,
): Promise<T> {
  if (Platform.OS !== 'android') return fn();
  const native = (NativeModules as { BulwarkFcm?: BulwarkFcmLockModule } | undefined)?.BulwarkFcm;
  if (
    typeof native?.acquireOAuthRefreshLease !== 'function'
    || typeof native?.releaseOAuthRefreshLease !== 'function'
  ) {
    return fn();
  }
  let leaseId: string | null = null;
  try {
    leaseId = await native.acquireOAuthRefreshLease(credentialsKey, waitMs);
  } catch {
    // Bridge unavailable: proceed so refresh is not permanently blocked.
    return fn();
  }
  try {
    return await fn();
  } finally {
    if (leaseId) {
      try {
        native.releaseOAuthRefreshLease(credentialsKey, leaseId);
      } catch {
        // Lease auto-expires natively.
      }
    }
  }
}
