import { describe, expect, it, vi } from 'vitest';
import { friendlyLoadError, viewerLoadFailure } from '../friendly-error';
import { fileErrorMessage } from '../file-errors';

vi.mock('../../stores/network-store', () => ({
  useNetworkStore: {
    getState: () => ({ online: true }),
  },
}));

const t = (key: string, fallback?: string) => fallback ?? key;

function namedError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

describe('friendlyLoadError and viewerLoadFailure (#229, #241)', () => {
  it('replaces transport errors with offline copy', () => {
    expect(friendlyLoadError(namedError('NetworkError', 'Network request failed'), {
      online: true,
      fallback: 'Failed',
    }, t)).toBe("You're offline. Reconnect and try again.");

    expect(friendlyLoadError(new TypeError('Network request failed'), {
      online: true,
      fallback: 'Failed',
      offlineMessage: 'Offline files',
    }, t)).toBe('Offline files');

    expect(friendlyLoadError(new Error('Anything'), {
      online: false,
      fallback: 'Failed',
    }, t)).toBe("You're offline. Reconnect and try again.");
  });

  it('keeps server error messages while online', () => {
    expect(friendlyLoadError(new Error('Server refused'), {
      online: true,
      fallback: 'Failed',
    }, t)).toBe('Server refused');
  });

  it('returns clear non-retryable copy when a message is gone', () => {
    expect(viewerLoadFailure({ gone: true, online: true, error: null }, t)).toEqual({
      message: 'This message is no longer available.',
      canRetry: false,
    });
  });

  it('returns retryable offline copy for uncached offline messages', () => {
    expect(viewerLoadFailure({
      gone: false,
      online: false,
      error: namedError('NetworkError', 'Network request failed'),
    }, t)).toEqual({
      message: "You're offline. This message hasn't been downloaded yet. Reconnect and try again.",
      canRetry: true,
    });

    expect(viewerLoadFailure({
      gone: false,
      online: true,
      error: namedError('NetworkError', 'Network request failed'),
    }, t)).toEqual({
      message: "You're offline. This message hasn't been downloaded yet. Reconnect and try again.",
      canRetry: true,
    });
  });

  it('returns retryable generic copy for non-network failures', () => {
    expect(viewerLoadFailure({
      gone: false,
      online: true,
      error: new Error('500'),
    }, t)).toEqual({
      message: "Couldn't load this message. Check your connection and try again.",
      canRetry: true,
    });
  });

  it('returns offline copy from fileErrorMessage on transport failures', () => {
    expect(fileErrorMessage(namedError('NetworkError', 'Network request failed'), t))
      .toBe("You're offline. Reconnect and try again.");
  });
});
