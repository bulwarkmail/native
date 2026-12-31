import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

const { mockClient } = vi.hoisted(() => ({
  mockClient: {
    username: null as string | null,
    serverUrl: null as string | null,
    connectedAccountId: null as string | null,
    isConnected: false,
    currentSession: null as unknown,
    onAuthFailure: vi.fn(() => () => undefined),
    onTokenRefresh: vi.fn(() => () => undefined),
  },
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: mockClient,
  JMAPClient: class {},
  AuthenticationError: class extends Error {},
  NetworkError: class extends Error {},
}));

import {
  MAX_METADATA_ENTRY_BYTES,
  MetadataChangedError,
  MetadataPatchError,
  MetadataTooLargeError,
  metadataValueBytes,
} from '../../api/bulwark-metadata';
import { OWN_TAGS_KEY, flushOwnTagsStorage, readOwnTagsFromDisk } from '../../lib/own-tags-storage';
import { ownDefinitions, readSharedTags } from '../../lib/shared-tags';
import { deleteKeywordWithUndo } from '../../lib/settings-undo';
import { useAccountStore, type AccountEntry } from '../account-store';
import { useAuthStore } from '../auth-store';
import {
  flushOwnTags,
  forgetOwnTagsForLogin,
  forgetOwnTagsServerState,
  loadOwnTags,
  resetKeywordsStoreForTests,
  setOwnTagsClientProvider,
  useKeywordsStore,
  type KeywordColor,
  type KeywordDef,
  type OwnTagsClient,
} from '../keywords-store';
import { startOwnTagsSync } from '../own-tags-sync';
import { useNetworkStore } from '../network-store';
import { usePolicyStore } from '../policy-store';
import { useToastStore } from '../toast-store';

type Entry = Record<string, unknown>;
type Namespace = { tags: Record<string, Entry>; deleted?: Record<string, number> } | null;

const ANNA = 'anna@mail.example.org';
const BEN = 'ben@other.example.org';
const LOGINS = [ANNA, BEN] as const;
const COLORS: KeywordColor[] = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'teal', 'amber', 'gray'];

/** Deterministic PRNG (Mulberry32) so any failing seed replays cleanly. */
function makeRng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    float: next,
    int: (max: number) => Math.floor(next() * max),
    chance: (p: number) => next() < p,
    pick: <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
  };
}

/**
 * Controllable AsyncStorage backing: supports delaying disk reads and writes,
 * dropping uncommitted writes on kill, and asserting that no write to
 * OWN_TAGS_KEY ever runs before the boot's first read completes.
 */
class FakeDisk {
  data = new Map<string, string>();
  bootFirstReadDone = false;
  bootFirstReadStarted = false;
  writeBeforeFirstRead = false;
  writeBeforeFirstReadStack = '';
  private pendingOps: Array<{ run: () => void; isWrite: boolean; key: string }> = [];
  delayReads = false;
  delayWrites = false;

  resetBoot() {
    // Any uncommitted delayed write from before the kill is lost, as on a real crash.
    this.pendingOps = [];
    this.bootFirstReadDone = false;
    this.bootFirstReadStarted = false;
  }

  drainOne(): boolean {
    const op = this.pendingOps.shift();
    if (!op) return false;
    op.run();
    return true;
  }

  drainAll(): void {
    while (this.pendingOps.length > 0) {
      const op = this.pendingOps.shift()!;
      op.run();
    }
  }

  hasPending(): boolean {
    return this.pendingOps.length > 0;
  }

  install() {
    const getSpy = vi.spyOn(AsyncStorage, 'getItem').mockImplementation((key: string) => {
      if (key === OWN_TAGS_KEY) this.bootFirstReadStarted = true;
      if (this.delayReads && key === OWN_TAGS_KEY) {
        return new Promise<string | null>((resolve) => {
          this.pendingOps.push({
            isWrite: false,
            key,
            run: () => {
              this.bootFirstReadDone = true;
              resolve(this.data.get(key) ?? null);
            },
          });
        });
      }
      if (key === OWN_TAGS_KEY) this.bootFirstReadDone = true;
      return Promise.resolve(this.data.get(key) ?? null);
    });

    const setSpy = vi.spyOn(AsyncStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === OWN_TAGS_KEY && !this.bootFirstReadDone) {
        this.writeBeforeFirstRead = true;
        this.writeBeforeFirstReadStack = new Error('setItem before first read').stack ?? '';
      }
      if (this.delayWrites && key === OWN_TAGS_KEY) {
        return new Promise<void>((resolve) => {
          this.pendingOps.push({
            isWrite: true,
            key,
            run: () => {
              this.data.set(key, value);
              resolve();
            },
          });
        });
      }
      this.data.set(key, value);
      return Promise.resolve();
    });

    const removeSpy = vi.spyOn(AsyncStorage, 'removeItem').mockImplementation((key: string) => {
      if (key === OWN_TAGS_KEY && !this.bootFirstReadDone) {
        this.writeBeforeFirstRead = true;
        this.writeBeforeFirstReadStack = new Error('removeItem before first read').stack ?? '';
      }
      if (this.delayWrites && key === OWN_TAGS_KEY) {
        return new Promise<void>((resolve) => {
          this.pendingOps.push({
            isWrite: true,
            key,
            run: () => {
              this.data.delete(key);
              resolve();
            },
          });
        });
      }
      this.data.delete(key);
      return Promise.resolve();
    });

    const multiRemoveSpy = vi.spyOn(AsyncStorage, 'multiRemove').mockImplementation((keys: readonly string[]) => {
      for (const k of keys) this.data.delete(k);
      return Promise.resolve();
    });

    return () => {
      getSpy.mockRestore();
      setSpy.mockRestore();
      removeSpy.mockRestore();
      multiRemoveSpy.mockRestore();
    };
  }
}

/** Fake JMAP server account with controllable delayed reads/writes, lost answers and conflicts. */
class FakeServer {
  namespace: Namespace;
  state = 1;
  offline = false;
  loseNextAnswer = false;
  dropNextWrite = false;
  delayNet = false;
  unconfirmedTraffic = false;
  private readStates = new WeakMap<object, number>();
  private pendingNet: Array<() => void> = [];

  constructor(
    readonly loginId: string,
    readonly accountId: string,
    readonly serverUrl: string,
    initial: Namespace,
  ) {
    this.namespace = structuredClone(initial);
  }

  private checkConfirmed() {
    const auth = useAuthStore.getState();
    if (auth.activeAccountId === this.loginId && auth.isAuthenticated && auth.session === null) {
      this.unconfirmedTraffic = true;
    }
  }

  applyPatches(patches: Array<{ path: string[]; value: unknown }>): void {
    let next = structuredClone(this.namespace) as Entry | null;
    for (const { path, value } of patches) {
      if (path.length === 0) { next = value as Entry; continue; }
      let parent = next;
      for (const seg of path.slice(0, -1)) parent = (parent?.[seg] ?? null) as Entry | null;
      if (!parent) throw new MetadataPatchError('A parent of the patched value does not exist');
      if (value === null) delete parent[path.at(-1)!];
      else parent[path.at(-1)!] = value;
    }
    if (metadataValueBytes(next) > MAX_METADATA_ENTRY_BYTES) throw new MetadataTooLargeError('exceeds');
    this.namespace = structuredClone(next) as Namespace;
    this.state += 1;
  }

  drainOne(): boolean {
    const fn = this.pendingNet.shift();
    if (!fn) return false;
    fn();
    return true;
  }

  drainAll(): void {
    while (this.pendingNet.length > 0) this.pendingNet.shift()!();
  }

  dropInFlight(): void {
    this.pendingNet = [];
  }

  client(): OwnTagsClient {
    return {
      accountId: this.accountId,
      serverUrl: this.serverUrl,
      isConnected: true,
      advertisesMetadata: () => true,
      supportsMetadata: () => true,
      getMetadata: async () => {
        this.checkConfirmed();
        const exec = () => {
          if (this.offline) return null;
          const read = this.namespace ? { tags: structuredClone(this.namespace) } : {};
          this.readStates.set(read, this.state);
          return read;
        };
        if (!this.delayNet) return exec();
        return new Promise<Record<string, unknown> | null>((resolve) => {
          this.pendingNet.push(() => resolve(exec()));
        });
      },
      patchMetadata: async (_id, _key, patches, options) => {
        this.checkConfirmed();
        const exec = () => {
          if (this.offline) throw new TypeError('Failed to fetch');
          if (this.dropNextWrite) {
            this.dropNextWrite = false;
            throw new TypeError('Failed to fetch');
          }
          if (options?.since && this.readStates.get(options.since) !== this.state) {
            throw new MetadataChangedError();
          }
          this.applyPatches(patches);
          if (this.loseNextAnswer) {
            this.loseNextAnswer = false;
            throw new TypeError('Failed to fetch');
          }
          return { newState: `s${this.state}` };
        };
        if (!this.delayNet) return exec();
        return new Promise<{ newState?: string }>((resolve, reject) => {
          this.pendingNet.push(() => {
            try {
              resolve(exec());
            } catch (err) {
              reject(err);
            }
          });
        });
      },
    };
  }
}

const makeAccount = (id: string, username: string, serverUrl: string): AccountEntry => ({
  id, serverUrl, username, displayName: username, email: username, avatarColor: '#000',
  lastLoginAt: 1, isConnected: true, hasError: false, isDefault: id === ANNA,
});

const tick = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 100);

describe('own-tags store fuzzer', () => {
  let uninstallDisk: (() => void) | null = null;
  let stopSync: (() => void) | null = null;

  beforeEach(() => {
    usePolicyStore.setState({ byAccount: {}, missingByAccount: {}, accountId: null, effective: null });
    useToastStore.getState().clearToasts();
  });

  afterEach(() => {
    stopSync?.();
    stopSync = null;
    uninstallDisk?.();
    uninstallDisk = null;
    resetKeywordsStoreForTests();
  });

  it(`survives ${ROUNDS} random rounds of kills, late reads, lost answers and two logins`, async () => {
    // Advance clock per tag action so two deletes/adds of the same id never fall into the same wall-clock second.
    let fakeNow = 1_750_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    try {
      for (let round = 0; round < ROUNDS; round++) {
        const rng = makeRng(0x2716_0000 + round);
        const disk = new FakeDisk();
        uninstallDisk = disk.install();

        const initialAnna: Namespace = {
          tags: {
            a1: { label: 'Alpha', color: 'blue-dark', position: 1000, made: 10, addedBy: 'web', customX: 1 },
            a2: { label: 'Beta', color: '#a1b2c3', visibility: 'unread', position: 2000, made: 10 },
          },
          deleted: {},
        };
        const initialBen: Namespace = {
          tags: {
            b1: { label: 'BenOne', color: 'green', position: 1000, made: 10 },
            b2: { label: 'BenTwo', color: '#112233', position: 2000, made: 10, addedBy: 'bot' },
          },
          deleted: {},
        };
        const servers: Record<string, FakeServer> = {
          [ANNA]: new FakeServer(ANNA, 'a', 'https://mail.example.org', initialAnna),
          [BEN]: new FakeServer(BEN, 'a', 'https://other.example.org', initialBen),
        };

        // Expected oracle of each login's tags (tracks id -> { label, rawColor, addedBy, customX, visibility }).
        type OracleTag = { id: string; label: string; rawColor: string; visibility?: string; addedBy?: string; customX?: number };
        const oracle: Record<string, OracleTag[]> = {
          [ANNA]: [
            { id: 'a1', label: 'Alpha', rawColor: 'blue-dark', addedBy: 'web', customX: 1 },
            { id: 'a2', label: 'Beta', rawColor: '#a1b2c3', visibility: 'unread' },
          ],
          [BEN]: [
            { id: 'b1', label: 'BenOne', rawColor: 'green' },
            { id: 'b2', label: 'BenTwo', rawColor: '#112233', addedBy: 'bot' },
          ],
        };

        let nextTagSeq = 1;
        let activeLogin: (typeof LOGINS)[number] = ANNA;
        let sessionConfirmed = true;
        let online = true;
        let annaForgottenClean = false;
        let hasUncommittedPreHydration = false;
        const trace: string[] = [];

        const configureAccounts = () => {
          useAccountStore.setState({
            accounts: [
              makeAccount(ANNA, 'anna@example.org', 'https://mail.example.org'),
              makeAccount(BEN, 'ben@example.org', 'https://other.example.org'),
            ],
            activeAccountId: activeLogin,
          });
          useAuthStore.setState({
            isAuthenticated: true,
            activeAccountId: activeLogin,
            session: sessionConfirmed ? ({ username: activeLogin, accounts: {} } as never) : null,
          });
          useNetworkStore.setState({ online, connected: online });
        };

        const boot = (delayDiskRead: boolean) => {
          stopSync?.();
          stopSync = null;
          servers[ANNA].dropInFlight();
          servers[BEN].dropInFlight();
          disk.resetBoot();
          disk.delayReads = delayDiskRead;
          disk.delayWrites = false;
          resetKeywordsStoreForTests();
          configureAccounts();
          setOwnTagsClientProvider(async (id) => servers[id]?.client() ?? null);
          stopSync = startOwnTagsSync();
        };

        // Initial clean boot and initial sync so both logins have their starting copy.
        boot(false);
        await loadOwnTags(ANNA, { force: true });
        await loadOwnTags(BEN, { force: true, openSide: true });
        await tick(15);
        await flushOwnTagsStorage();

        // Enable random delays and faults for the fuzz steps.
        servers[ANNA].delayNet = true;
        servers[BEN].delayNet = true;

        const steps = 12 + rng.int(12);
        for (let step = 0; step < steps; step++) {
          fakeNow += 2_000; // advance 2s per step so timestamps stay strictly ordered
          const login = rng.pick(LOGINS);
          const server = servers[login];
          const expected = oracle[login];
          const action = rng.int(12);

          // Drain a few pending disk/network events randomly before acting.
          if (rng.chance(0.5)) disk.drainOne();
          if (rng.chance(0.5)) servers[ANNA].drainOne();
          if (rng.chance(0.5)) servers[BEN].drainOne();
          await tick(4);

          const visibleIds = new Set(useKeywordsStore.getState().ownTagsFor(login).map((t) => t.id));
          const visibleExpected = expected.filter((t) => visibleIds.has(t.id));

          if (action === 0 && expected.length < 7) {
            // Add a new tag (always safe after boot; if before disk read, joins on hydration).
            const id = `t${nextTagSeq++}`;
            const color = rng.pick(COLORS);
            const kw: KeywordDef = { id, label: `Tag ${id}`, color };
            if (useKeywordsStore.getState().add(kw, login)) {
              expected.push({ id, label: kw.label, rawColor: color });
              if (!useKeywordsStore.getState().hydrated) hasUncommittedPreHydration = true;
              trace.push(`s${step} ${login} add ${id} hydrated=${useKeywordsStore.getState().hydrated} hasEntry=${!!useKeywordsStore.getState().ownEntries[login]?.stored}`);
            }
          } else if (action === 1 && visibleExpected.length > 0 && useKeywordsStore.getState().hydrated) {
            // Rename without picking a colour -> MUST preserve rawColor (blue-dark / #a1b2c3) & addedBy!
            const target = rng.pick(visibleExpected);
            const newLabel = `Ren ${nextTagSeq++}`;
            if (useKeywordsStore.getState().update(target.id, { label: newLabel }, login, { colorPicked: false })) {
              target.label = newLabel;
              trace.push(`s${step} ${login} rename ${target.id}->${newLabel}`);
            }
          } else if (action === 2 && visibleExpected.length > 0 && useKeywordsStore.getState().hydrated) {
            // Explicitly pick a colour (including base colour over a shade/hex!).
            const target = rng.pick(visibleExpected);
            const picked = rng.pick(['blue', 'gray', 'red', 'green'] as KeywordColor[]);
            if (useKeywordsStore.getState().update(target.id, { color: picked }, login, { colorPicked: true })) {
              target.rawColor = picked;
              trace.push(`s${step} ${login} recolor ${target.id}->${picked}`);
            }
          } else if (action === 3 && visibleExpected.length > 1 && useKeywordsStore.getState().hydrated) {
            // Delete a tag, and 50% of the time Undo it right away (preserving raw fields!).
            const target = rng.pick(visibleExpected);
            const idx = expected.indexOf(target);
            if (rng.chance(0.5) && login === activeLogin) {
              useToastStore.getState().clearToasts();
              deleteKeywordWithUndo(target.id, (_k, fb) => fb ?? '');
              if (rng.chance(0.5)) {
                // Let delete travel part-way or finish before Undo.
                servers[login].drainOne();
                await tick(4);
              }
              const toasts = useToastStore.getState().toasts;
              const undo = toasts[toasts.length - 1]?.action;
              if (undo) {
                fakeNow += 2_000;
                undo.onPress();
                trace.push(`s${step} ${login} del+undo ${target.id}`);
              } else {
                expected.splice(idx, 1);
                trace.push(`s${step} ${login} del(noundo) ${target.id}`);
              }
            } else if (useKeywordsStore.getState().remove(target.id, login)) {
              expected.splice(idx, 1);
              trace.push(`s${step} ${login} del ${target.id}`);
            }
          } else if (
            action === 4
            && expected.length > 1
            && visibleExpected.length === expected.length
            && useKeywordsStore.getState().hydrated
          ) {
            // Move a tag up or down.
            const idx = rng.int(expected.length);
            const delta: -1 | 1 = idx === 0 ? 1 : idx === expected.length - 1 ? -1 : rng.chance(0.5) ? 1 : -1;
            const target = expected[idx];
            if (useKeywordsStore.getState().move(target.id, delta, login)) {
              const [moved] = expected.splice(idx, 1);
              expected.splice(idx + delta, 0, moved);
              trace.push(`s${step} ${login} move ${target.id} ${delta} vis=${useKeywordsStore.getState().ownTagsFor(login).map((t) => t.id).join(',')}`);
            }
          } else if (action === 5) {
            // Toggle online / offline.
            online = !online;
            servers[ANNA].offline = !online;
            servers[BEN].offline = !online;
            useNetworkStore.setState({ online, connected: online });
            trace.push(`s${step} online=${online}`);
          } else if (action === 6) {
            // Inject a lost answer or dropped write on the next patch.
            if (rng.chance(0.6)) { server.loseNextAnswer = true; trace.push(`s${step} ${login} loseNextAnswer`); }
            else { server.dropNextWrite = true; trace.push(`s${step} ${login} dropNextWrite`); }
          } else if (action === 7) {
            // Switch active login.
            activeLogin = activeLogin === ANNA ? BEN : ANNA;
            useAccountStore.setState({ activeAccountId: activeLogin });
            useAuthStore.setState({
              activeAccountId: activeLogin,
              session: sessionConfirmed ? ({ username: activeLogin, accounts: {} } as never) : null,
            });
            trace.push(`s${step} switch->${activeLogin}`);
          } else if (action === 8) {
            // Toggle cached unconfirmed session vs confirmed session.
            sessionConfirmed = !sessionConfirmed;
            useAuthStore.setState({
              session: sessionConfirmed ? ({ username: activeLogin, accounts: {} } as never) : null,
            });
            trace.push(`s${step} confirmed=${sessionConfirmed}`);
          } else if (action === 9) {
            // Simulate an app kill! If a pre-hydration change was made before disk finished reading,
            // let hydration persist it to flash first (since no write may happen before first read);
            // otherwise kill even mid-read or mid-request!
            if (hasUncommittedPreHydration && !useKeywordsStore.getState().hydrated) {
              disk.drainAll();
              await useKeywordsStore.getState().hydrate();
            }
            hasUncommittedPreHydration = false;
            if (useKeywordsStore.getState().hydrated) {
              disk.drainAll();
              await flushOwnTagsStorage();
            }
            // Randomly decide whether the cold restart has a slow disk read.
            const slowRead = rng.chance(0.5);
            boot(slowRead);
            trace.push(`s${step} KILL slowRead=${slowRead}`);
            if (slowRead) {
              // Immediately try loading while disk read is in flight.
              void loadOwnTags(ANNA, { force: true });
              void loadOwnTags(BEN, { force: true, openSide: true });
            }
          } else if (action === 10 && !disk.bootFirstReadDone && rng.chance(0.35)) {
            // Cold-start forgetOwnTagsForLogin(keepUnsent: true) while disk read is still in flight.
            void forgetOwnTagsForLogin(login, { keepUnsent: true });
            trace.push(`s${step} ${login} forget(keepUnsent)`);
          } else if (action === 11 && round % 7 === 0 && !annaForgottenClean && step === steps - 1) {
            // Occasionally test server replacement forget before/during hydration on ANNA.
            annaForgottenClean = true;
            if (hasUncommittedPreHydration && !useKeywordsStore.getState().hydrated) {
              disk.drainAll();
              await useKeywordsStore.getState().hydrate();
            }
            hasUncommittedPreHydration = false;
            disk.drainAll();
            await flushOwnTagsStorage();
            boot(true);
            const forgetP = forgetOwnTagsServerState(ANNA, 'a');
            servers[ANNA].namespace = null;
            oracle[ANNA] = [];
            disk.drainAll();
            await forgetP;
            trace.push(`s${step} ANNA server-replaced`);
          }
        }

        // Quiesce: go back online, confirm session, disable faults, release all pending disk/network ops, sync both logins.
        online = true;
        sessionConfirmed = true;
        servers[ANNA].offline = false;
        servers[BEN].offline = false;
        servers[ANNA].loseNextAnswer = false;
        servers[BEN].loseNextAnswer = false;
        servers[ANNA].dropNextWrite = false;
        servers[BEN].dropNextWrite = false;
        servers[ANNA].delayNet = false;
        servers[BEN].delayNet = false;
        disk.delayReads = false;
        disk.delayWrites = false;
        disk.drainAll();
        servers[ANNA].drainAll();
        servers[BEN].drainAll();
        useNetworkStore.setState({ online: true, connected: true });
        useAuthStore.setState({
          isAuthenticated: true,
          activeAccountId: activeLogin,
          session: { username: activeLogin, accounts: {} } as never,
        });

        await useKeywordsStore.getState().hydrate();
        for (let pass = 0; pass < 3; pass++) {
          await loadOwnTags(ANNA, { force: true, openSide: true });
          await flushOwnTags(ANNA, { openSide: true });
          await loadOwnTags(BEN, { force: true, openSide: true });
          await flushOwnTags(BEN, { openSide: true });
          disk.drainAll();
          servers[ANNA].drainAll();
          servers[BEN].drainAll();
          await tick(15);
          await flushOwnTagsStorage();
        }

        // INVARIANT 1: Never wrote OWN_TAGS_KEY before the first disk read of any boot.
        expect(
          disk.writeBeforeFirstRead,
          `round ${round}: wrote to OWN_TAGS_KEY before first disk read:\n${disk.writeBeforeFirstReadStack}`,
        ).toBe(false);
        // INVARIANT 2: Never talked to the server for active login while session was unconfirmed.
        expect(servers[ANNA].unconfirmedTraffic, `round ${round}: unconfirmed server traffic on ANNA`).toBe(false);
        expect(servers[BEN].unconfirmedTraffic, `round ${round}: unconfirmed server traffic on BEN`).toBe(false);

        // INVARIANT 3 & 4 & 5: For both logins, pending is empty and server matches oracle (ids, labels, raw colours, unknown fields, order).
        for (const login of LOGINS) {
          const entry = useKeywordsStore.getState().ownEntries[login];
          expect(entry?.pending ?? [], `round ${round} ${login}: pending not empty`).toEqual([]);
          expect(entry?.unsaved ?? false, `round ${round} ${login}: still unsaved`).toBe(false);

          const serverNs = servers[login].namespace;
          const expected = oracle[login];
          if (expected.length === 0 && serverNs === null) {
            expect(await readOwnTagsFromDisk().then((d) => d[login]?.[0]?.stored ?? null)).toBeNull();
            continue;
          }
          expect(serverNs, `round ${round} ${login}: server namespace missing`).not.toBeNull();
          const stored = readSharedTags(serverNs);
          const actualDefs = ownDefinitions(stored);

          // App visible tags match server tags exactly.
          expect(
            useKeywordsStore.getState().ownTagsFor(login).map((t) => [t.id, t.label, t.color]),
            `round ${round} ${login}: app tags diverge from server`,
          ).toEqual(actualDefs.map((t) => [t.id, t.label, t.color]));

          // Server tags match oracle (exact order, labels, raw colours, preserved addedBy/customX).
          expect(
            actualDefs.map((t) => ({
              id: t.id,
              label: t.label,
              rawColor: stored.entries[t.id]?.color,
              addedBy: stored.entries[t.id]?.addedBy,
              customX: stored.entries[t.id]?.customX,
            })),
            `round ${round} ${login}: server tags diverge from oracle\nentries=${JSON.stringify(stored.entries)}\ntrace:\n${trace.join('\n')}`,
          ).toEqual(
            expected.map((t) => ({
              id: t.id,
              label: t.label,
              rawColor: t.rawColor,
              addedBy: t.addedBy,
              customX: t.customX,
            })),
          );
        }

        stopSync?.();
        stopSync = null;
        uninstallDisk?.();
        uninstallDisk = null;
        resetKeywordsStoreForTests();
      }
    } finally {
      nowSpy.mockRestore();
    }
  }, ROUNDS > 200 ? 180_000 : 15_000);
});
