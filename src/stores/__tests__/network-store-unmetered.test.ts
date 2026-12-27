import NetInfo from '@react-native-community/netinfo';
import { describe, expect, it, vi } from 'vitest';
import { useNetworkStore } from '../network-store';

describe('unmetered', () => {
  it.each([
    ['wifi', false, true],
    ['wifi', true, false],
    ['cellular', false, false],
  ])('on %s with isConnectionExpensive %s is %s', (type, isConnectionExpensive, expected) => {
    useNetworkStore.getState().init();
    const listener = vi.mocked(NetInfo.addEventListener).mock.lastCall![0];
    listener({ type, isConnected: true, isInternetReachable: true, details: { isConnectionExpensive } } as never);
    expect(useNetworkStore.getState().unmetered).toBe(expected);
  });
});
