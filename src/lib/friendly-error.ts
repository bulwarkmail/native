import { isTransientNetworkError } from './network-error';
import type { TranslateFn } from '../stores/locale-store';

export interface FriendlyLoadErrorOptions {
  online: boolean;
  fallback: string;
  offlineMessage?: string;
}

function isOfflineTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'NetworkError') return true;
  if (error.name === 'TypeError') {
    const msg = error.message.toLowerCase();
    return msg.includes('network request failed') || msg.includes('failed to fetch');
  }
  return false;
}

/**
 * Convert a failed load error into copy a user can act on, replacing raw
 * transport errors (like "Network request failed") with offline guidance.
 */
export function friendlyLoadError(
  error: unknown,
  options: FriendlyLoadErrorOptions,
  t: TranslateFn,
): string {
  if (!options.online || isOfflineTransportError(error)) {
    return options.offlineMessage
      ?? t('offline.load_failed', "You're offline. Reconnect and try again.");
  }
  return error instanceof Error && error.message.trim() ? error.message : options.fallback;
}

export interface ViewerLoadFailureInput {
  gone: boolean;
  online: boolean;
  error: unknown;
}

export function viewerLoadFailure(
  input: ViewerLoadFailureInput,
  t: TranslateFn,
): { message: string; canRetry: boolean } {
  if (input.gone) {
    return {
      message: t('deep_link.message_not_found', 'This message is no longer available.'),
      canRetry: false,
    };
  }
  if (!input.online || isTransientNetworkError(input.error)) {
    return {
      message: t(
        'email_viewer.offline_uncached',
        "You're offline. This message hasn't been downloaded yet. Reconnect and try again.",
      ),
      canRetry: true,
    };
  }
  return {
    message: t(
      'email_viewer.load_failed_retry',
      "Couldn't load this message. Check your connection and try again.",
    ),
    canRetry: true,
  };
}
