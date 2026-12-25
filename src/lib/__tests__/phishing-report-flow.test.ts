import { describe, it, expect, vi, beforeEach } from 'vitest';

const { client, store, sendPhishingReport } = vi.hoisted(() => ({
  client: { isConnected: true, username: 'me', serverUrl: 'https://a.example' },
  store: { activeAccountId: 'me@a.example', markSpam: vi.fn(async () => undefined) },
  sendPhishingReport: vi.fn(async () => undefined),
}));
vi.mock('expo-constants', () => ({ default: { expoConfig: { version: '1' } } }));
vi.mock('../../api/jmap-client', () => ({ jmapClient: client }));
vi.mock('../../api/phishing-report', () => ({ sendPhishingReport }));
vi.mock('../../stores/email-store', () => ({ useEmailStore: { getState: () => store } }));

import { reportEmailAsPhishing } from '../phishing-report-flow';

const report = () => reportEmailAsPhishing({ id: 'm1' } as never, undefined, { address: 'soc@a.example' } as never, (_k, fallback) => fallback);

beforeEach(() => {
  vi.clearAllMocks();
  client.serverUrl = 'https://a.example';
  store.activeAccountId = 'me@a.example';
});

describe('reportEmailAsPhishing', () => {
  it('moves the reported message to Junk', async () => {
    expect(await report()).toBe('moved');
    expect(store.markSpam).toHaveBeenCalledTimes(1);
  });

  it('moves nothing in an account opened while the report went out', async () => {
    sendPhishingReport.mockImplementationOnce(async () => { store.activeAccountId = 'me@b.example'; });
    expect(await report()).toBe('notMoved');
    store.activeAccountId = 'me@a.example';
    sendPhishingReport.mockImplementationOnce(async () => { client.serverUrl = 'https://b.example'; });
    expect(await report()).toBe('notMoved');
    expect(store.markSpam).not.toHaveBeenCalled();
  });
});
