import { describe, it, expect, vi, beforeEach } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

// A composer whose draft couldn't reach the server (expired session, offline)
// kept it on the device (lib/compose-rescue). The Outbox flush, which runs
// once the account's session is up again, saves it to Drafts and says so.

vi.mock('@react-native-community/netinfo', () => ({
  default: {
    addEventListener: () => () => undefined,
    fetch: async () => ({ isConnected: true, isInternetReachable: true }),
  },
}));

const client = vi.hoisted(() => ({ served: null as string | null }));
vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    accountId: 'personal',
    get isConnected() { return client.served !== null; },
    get username() { return client.served ? client.served.split('@')[0] : null; },
    get serverUrl() { return client.served ? `https://${client.served.split('@')[1]}` : null; },
  },
}));

const saveDraftVersion = vi.fn(async (..._a: any[]) => ({ id: 'd2', attachments: [] }));
vi.mock('../../api/email', () => ({
  saveDraftVersion: (...a: any[]) => saveDraftVersion(...a),
  getMailboxes: vi.fn(async () => [{ id: 'new-drafts', role: 'drafts' }]),
  patchKeywordsForEmails: vi.fn(async () => undefined),
  setEmailMailboxes: vi.fn(async () => undefined),
  destroyEmails: vi.fn(async () => undefined),
}));

import { makePgpKey } from '../../lib/crypto/__tests__/helpers';
import { sealedText } from '../../lib/crypto/sealed-draft';
import { useCryptoKeysStore } from '../crypto-keys-store';
import { useOutboxStore } from '../outbox-store';
import { useNetworkStore } from '../network-store';
import { useToastStore } from '../toast-store';
import {
  bccSendFinished, bccSendStarted, composerClosed, composerOpened, forgetRescuedDraft, forgetServerIdsOfDrafts, onServerChange, rescueDraft, rescuedDrafts,
  sameServerCheck, takeUnfinishedBcc, type RescuedDraft,
} from '../../lib/compose-rescue';

const ACCOUNT = 'user1@mail.example.org';

function kept(id: string, extra: Partial<RescuedDraft> = {}): RescuedDraft {
  return {
    id,
    savedAt: 1,
    outgoing: { from: [{ email: 'user1@example.org' }], to: [{ email: 'bob@example.org' }], subject: 'Plans', htmlBody: '<p>Hi</p>' } as never,
    draftsMailboxId: 'drafts',
    previousDraftId: 'd1',
    ...extra,
  };
}

const flushed = async () => {
  await useOutboxStore.getState().flush();
  // The kept drafts are saved beside the queue's own flush.
  await vi.waitFor(async () => {
    expect((await rescuedDrafts(ACCOUNT)).filter((d) => !d.id.startsWith('open'))).toEqual([]);
  });
};

beforeEach(async () => {
  vi.clearAllMocks();
  client.served = ACCOUNT;
  useNetworkStore.setState({ online: true, connected: true });
  useToastStore.setState({ toasts: [] });
  for (const d of await rescuedDrafts(ACCOUNT)) await forgetRescuedDraft(ACCOUNT, d.id);
  await useOutboxStore.getState().setAccount(null);
  await useOutboxStore.getState().setAccount(ACCOUNT);
  await useOutboxStore.getState().clear();
  await useOutboxStore.getState().resume(ACCOUNT);
  // Let the kept-draft pass of that flush finish before the test keeps any.
  await new Promise((r) => setTimeout(r, 20));
  saveDraftVersion.mockClear();
});

describe('drafts kept on the device', () => {
  it('go to Drafts, replacing the version saved before, once the session is back', async () => {
    await rescueDraft(ACCOUNT, kept('c1'));
    await flushed();
    expect(saveDraftVersion).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'Plans' }), 'drafts', 'd1', undefined, undefined,
    );
    await vi.waitFor(() => expect(useToastStore.getState().toasts.map((t) => t.title)).toContain('Saved to Drafts'));
  });

  it('replaces the personal draft when recovery saves to a group with overlapping ids', async () => {
    await rescueDraft(ACCOUNT, kept('c1', { jmapAccountId: 'group' }));
    await flushed();
    expect(saveDraftVersion).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'Plans' }), 'drafts', 'd1', 'group', 'personal',
    );
  });

  it('go to the Drafts folder of a changed server without replacing anything there', async () => {
    await rescueDraft(ACCOUNT, kept('c1', { jmapAccountId: 'g', previousDraftAccountId: 'g' }));
    await forgetServerIdsOfDrafts(ACCOUNT);
    await flushed();
    expect(saveDraftVersion).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'Plans' }), 'new-drafts', undefined, undefined, undefined,
    );
  });

  it('go to Drafts encrypted when the message was marked for it, and stay without a key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await rescueDraft(ACCOUNT, kept('c1', { encrypt: 'pgp' }));
    await forgetServerIdsOfDrafts(ACCOUNT);
    await useOutboxStore.getState().flush();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[compose-rescue] save failed', expect.anything()), 15_000);
    expect(saveDraftVersion).not.toHaveBeenCalled();
    expect(await rescuedDrafts(ACCOUNT)).toHaveLength(1);
    warn.mockRestore();

    const { publicKey } = await makePgpKey('user1@example.org');
    useCryptoKeysStore.setState({ keys: [{ kind: 'pgp', id: 'k', emails: ['user1@example.org'], publicKeyArmored: publicKey, hasPrivate: true, expiration: null } as never] });
    await flushed();
    const [saved] = saveDraftVersion.mock.calls[0];
    expect(saved.subject).toBe('Plans');
    expect(saved.htmlBody).toBeUndefined();
    expect(sealedText(saved.textBody)?.mode).toBe('pgp');
    useCryptoKeysStore.setState({ keys: [] });
  }, 20_000);

  it('tell open composers of the account that their ids no longer count', async () => {
    const here = sameServerCheck(ACCOUNT);
    const elsewhere = sameServerCheck('other@mail.example.org');
    const told = vi.fn();
    const stop = onServerChange(told);
    await forgetServerIdsOfDrafts(ACCOUNT);
    stop();
    expect(told.mock.calls).toEqual([[ACCOUNT]]);
    expect([here(), elsewhere(), sameServerCheck(ACCOUNT)()]).toEqual([false, true, true]);
  });

  it('are not reported as kept when the device refuses the write', async () => {
    vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('database or disk is full'));
    await expect(rescueDraft(ACCOUNT, kept('c1'))).rejects.toThrow('disk is full');
    expect(await rescuedDrafts(ACCOUNT)).toEqual([]);
  });

  it('stay while the client serves another account, or the server refuses them', async () => {
    await rescueDraft(ACCOUNT, kept('c1'));
    client.served = 'other@mail.example.org';
    await useOutboxStore.getState().flush();
    expect(saveDraftVersion).not.toHaveBeenCalled();
    expect(await rescuedDrafts(ACCOUNT)).toHaveLength(1);

    client.served = ACCOUNT;
    saveDraftVersion.mockRejectedValueOnce(new Error('Session expired'));
    await useOutboxStore.getState().flush();
    await vi.waitFor(() => expect(saveDraftVersion).toHaveBeenCalledTimes(1));
    expect(await rescuedDrafts(ACCOUNT)).toHaveLength(1);
  });

  it('skip a composer that is still open, which saves its own draft', async () => {
    composerOpened('open-1');
    await rescueDraft(ACCOUNT, kept('open-1'));
    await rescueDraft(ACCOUNT, kept('c2', { previousDraftId: undefined }));
    await flushed();
    expect(saveDraftVersion).toHaveBeenCalledTimes(1);
    expect(saveDraftVersion.mock.calls[0][2]).toBeUndefined();
    expect((await rescuedDrafts(ACCOUNT)).map((d) => d.id)).toEqual(['open-1']);
    composerClosed('open-1');
  });
});

describe('Bcc copies the app was killed over', () => {
  it('are named at the next start, once, and not while they are still being sent', async () => {
    const send = { id: 'c9', subject: 'Plans', recipients: ['hidden@example.org'] };
    await bccSendStarted(ACCOUNT, send);
    expect(await takeUnfinishedBcc(ACCOUNT)).toEqual([]);

    // A new process knows only what is on the device.
    vi.resetModules();
    const restarted = await import('../../lib/compose-rescue');
    expect(await restarted.takeUnfinishedBcc(ACCOUNT)).toEqual([send]);
    expect(await restarted.takeUnfinishedBcc(ACCOUNT)).toEqual([]);

    await bccSendStarted(ACCOUNT, send);
    await bccSendFinished(ACCOUNT, send.id);
    expect(await takeUnfinishedBcc(ACCOUNT)).toEqual([]);
  });
});
