import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NativeModules, Platform } from 'react-native';
import { withNativeRefreshLock } from '../oauth-refresh-lock';

const nativeFcm = NativeModules as {
  BulwarkFcm?: {
    acquireOAuthRefreshLease?: ReturnType<typeof vi.fn>;
    releaseOAuthRefreshLease?: ReturnType<typeof vi.fn>;
  };
};

describe('withNativeRefreshLock (#176)', () => {
  const origOs = Platform.OS;
  const origFcm = nativeFcm.BulwarkFcm;

  beforeEach(() => {
    vi.clearAllMocks();
    (Platform as { OS: string }).OS = 'android';
    nativeFcm.BulwarkFcm = {
      acquireOAuthRefreshLease: vi.fn(async () => 'lease-1'),
      releaseOAuthRefreshLease: vi.fn(),
    };
  });

  afterEach(() => {
    (Platform as { OS: string }).OS = origOs;
    nativeFcm.BulwarkFcm = origFcm;
  });

  it('acquires and releases the native lease around fn on Android', async () => {
    const order: string[] = [];
    nativeFcm.BulwarkFcm!.acquireOAuthRefreshLease!.mockImplementation(async () => {
      order.push('acquire');
      return 'lease-42';
    });
    nativeFcm.BulwarkFcm!.releaseOAuthRefreshLease!.mockImplementation(() => {
      order.push('release');
    });

    const out = await withNativeRefreshLock('jmap_credentials__u1', async () => {
      order.push('work');
      return 7;
    }, 5000);

    expect(out).toBe(7);
    expect(order).toEqual(['acquire', 'work', 'release']);
    expect(nativeFcm.BulwarkFcm!.acquireOAuthRefreshLease).toHaveBeenCalledWith('jmap_credentials__u1', 5000);
    expect(nativeFcm.BulwarkFcm!.releaseOAuthRefreshLease).toHaveBeenCalledWith('jmap_credentials__u1', 'lease-42');
  });

  it('releases the lease when fn throws', async () => {
    await expect(
      withNativeRefreshLock('jmap_credentials__u1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(nativeFcm.BulwarkFcm!.releaseOAuthRefreshLease).toHaveBeenCalledWith('jmap_credentials__u1', 'lease-1');
  });

  it('falls back to running fn when the platform is iOS or the native method is absent', async () => {
    (Platform as { OS: string }).OS = 'ios';
    expect(await withNativeRefreshLock('k', async () => 'ios-ok')).toBe('ios-ok');
    expect(nativeFcm.BulwarkFcm!.acquireOAuthRefreshLease).not.toHaveBeenCalled();

    (Platform as { OS: string }).OS = 'android';
    nativeFcm.BulwarkFcm = undefined;
    expect(await withNativeRefreshLock('k', async () => 'missing-ok')).toBe('missing-ok');
  });
});
