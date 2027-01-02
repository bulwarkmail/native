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
import { applySharedTagChanges, ownDefinitions, ownTagChanges, planSharedTagsSave, readSharedTags } from '../../lib/shared-tags';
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
  type KeywordVisibility,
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
const WEB_SHADES = ['blue-dark', 'red-light', '#a1b2c3', '#445566', '#778899'] as const;
const VISIBILITIES: KeywordVisibility[] = ['show', 'hide', 'unread'];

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
    // Any uncommitted delayed write from before the kill never reached flash.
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
      this.pendingOps.shift()!.run();
    }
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

/** Fake JMAP server account with controllable delayed reads/writes, lost answers and post-kill arriving requests. */
class FakeServer {
  namespace: Namespace;
  state = 1;
  offline = false;
  loseNextAnswer = false;
  dropNextWrite = false;
  delayNet = false;
  unconfirmedTraffic = false;
  private readStates = new WeakMap<object, number>();
  private pendingNet: Array<{ kind: 'read' | 'write'; run: () => void; dead?: boolean }> = [];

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

  /**
   * Simulates an app kill on in-flight network traffic:
   * - pending reads are dropped (the dead process never reads their answer),
   * - pending writes may stay on the wire when `keepOpenWrites` is true so they
   *   still arrive at the server after the next boot (with their answer lost to the dead process).
   */
  onKill(keepOpenWrites: boolean): number {
    if (!keepOpenWrites) {
      this.pendingNet = [];
      return 0;
    }
    this.pendingNet = this.pendingNet
      .filter((op) => op.kind === 'write')
      .map((op) => ({ ...op, dead: true }));
    return this.pendingNet.length;
  }

  drainDeadWrites(): number {
    let count = 0;
    const kept: typeof this.pendingNet = [];
    for (const op of this.pendingNet) {
      if (op.dead) {
        op.run();
        count++;
      } else {
        kept.push(op);
      }
    }
    this.pendingNet = kept;
    return count;
  }

  drainOne(): boolean {
    const op = this.pendingNet.shift();
    if (!op) return false;
    op.run();
    return true;
  }

  drainAll(): void {
    while (this.pendingNet.length > 0) this.pendingNet.shift()!.run();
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
          this.pendingNet.push({ kind: 'read', run: () => resolve(exec()) });
        });
      },
      patchMetadata: async (_id, _key, patches, options) => {
        this.checkConfirmed();
        const exec = (dead: boolean) => {
          if (!dead && this.offline) throw new TypeError('Failed to fetch');
          if (!dead && this.dropNextWrite) {
            this.dropNextWrite = false;
            throw new TypeError('Failed to fetch');
          }
          if (options?.since && this.readStates.get(options.since) !== this.state) {
            throw new MetadataChangedError();
          }
          this.applyPatches(patches);
          if (dead || this.loseNextAnswer) {
            if (!dead) this.loseNextAnswer = false;
            throw new TypeError('Failed to fetch');
          }
          return { newState: `s${this.state}` };
        };
        if (!this.delayNet) return exec(false);
        return new Promise<{ newState?: string }>((resolve, reject) => {
          const item: { kind: 'write'; run: () => void; dead?: boolean } = {
            kind: 'write',
            run: () => {
              try {
                resolve(exec(!!item.dead));
              } catch (err) {
                reject(err);
              }
            },
          };
          this.pendingNet.push(item);
        });
      },
    };
  }
}

/**
 * Second device (webmail) acting on the same server through the real contract
 * (`readSharedTags`, `ownTagChanges`, `planSharedTagsSave`).
 */
function device2Apply(
  server: FakeServer,
  nowSec: number,
  fn: (list: KeywordDef[], stored: ReturnType<typeof readSharedTags>) => {
    after: KeywordDef[];
    pickedColors?: Set<string>;
    rawPatches?: Record<string, Record<string, unknown>>;
  },
): boolean {
  if (!server.namespace) return false;
  const stored = readSharedTags(server.namespace);
  const before = ownDefinitions(stored);
  const { after, pickedColors, rawPatches } = fn(before, stored);
  const changes = ownTagChanges(stored, after, nowSec, pickedColors ? { pickedColors } : undefined);
  if (rawPatches) {
    for (const change of changes) {
      const extra = rawPatches[change.id];
      if (extra && change.value) change.value = { ...change.value, ...extra };
    }
  }
  if (changes.length === 0) return false;
  const plan = planSharedTagsSave(stored, changes);
  if (plan.patches.length === 0) return false;
  server.applyPatches(plan.patches);
  return true;
}

const makeAccount = (id: string, username: string, serverUrl: string): AccountEntry => ({
  id, serverUrl, username, displayName: username, email: username, avatarColor: '#000',
  lastLoginAt: 1, isConnected: true, hasError: false, isDefault: id === ANNA,
});

const tick = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const normVis = (v: unknown): KeywordVisibility =>
  (v === 'hide' || v === 'unread' ? v : 'show');

const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 200);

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

  it(`survives ${ROUNDS} random rounds with two devices, kills, late reads, lost answers, dropped writes and two logins`, async () => {
    let fakeNow = 1_750_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    try {
      for (let round = 0; round < ROUNDS; round++) {
        const rng = makeRng(0x2716_2000 + round);
        const disk = new FakeDisk();
        uninstallDisk = disk.install();

        const initialAnna: Namespace = {
          tags: {
            a1: { label: 'Alpha', color: 'blue-dark', visibility: 'show', position: 1000, made: 10, addedBy: 'web', customX: 1 },
            a2: { label: 'Beta', color: '#a1b2c3', visibility: 'unread', position: 2000, made: 10 },
          },
          deleted: {},
        };
        const initialBen: Namespace = {
          tags: {
            b1: { label: 'BenOne', color: 'green', visibility: 'show', position: 1000, made: 10 },
            b2: { label: 'BenTwo', color: '#112233', visibility: 'hide', position: 2000, made: 10, addedBy: 'bot' },
          },
          deleted: {},
        };
        const servers: Record<string, FakeServer> = {
          [ANNA]: new FakeServer(ANNA, 'a', 'https://mail.example.org', initialAnna),
          [BEN]: new FakeServer(BEN, 'a', 'https://other.example.org', initialBen),
        };

        type OracleTag = {
          id: string;
          label: string;
          rawColor: string;
          visibility: KeywordVisibility;
          addedBy?: string;
          customX?: number;
        };
        const oracle: Record<string, OracleTag[]> = {
          [ANNA]: [
            { id: 'a1', label: 'Alpha', rawColor: 'blue-dark', visibility: 'show', addedBy: 'web', customX: 1 },
            { id: 'a2', label: 'Beta', rawColor: '#a1b2c3', visibility: 'unread' },
          ],
          [BEN]: [
            { id: 'b1', label: 'BenOne', rawColor: 'green', visibility: 'show' },
            { id: 'b2', label: 'BenTwo', rawColor: '#112233', visibility: 'hide', addedBy: 'bot' },
          ],
        };

        // Track tags that must stay deleted (e.g. deleted by Device 2 after a lost-answer add)
        // and tags re-created by Device 2 after a lost-answer delete (must survive with exact fields).
        const mustStayDeleted: Record<string, Set<string>> = { [ANNA]: new Set(), [BEN]: new Set() };
        const mustSurviveWeb: Record<string, Map<string, OracleTag>> = { [ANNA]: new Map(), [BEN]: new Map() };

        // 25% of rounds exercise brutal dirty crashes where uncommitted AsyncStorage writes never hit flash.
        const dirtyCrashRound = round % 4 === 3;
        let droppedDirtyWrite = false;
        let orderAmbiguous: Record<string, boolean> = { [ANNA]: false, [BEN]: false };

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

        const boot = (delayDiskRead: boolean, keepOpenWrites = false) => {
          stopSync?.();
          stopSync = null;
          const keptA = servers[ANNA].onKill(keepOpenWrites);
          const keptB = servers[BEN].onKill(keepOpenWrites);
          disk.resetBoot();
          disk.delayReads = delayDiskRead;
          disk.delayWrites = dirtyCrashRound;
          resetKeywordsStoreForTests();
          configureAccounts();
          setOwnTagsClientProvider(async (id) => servers[id]?.client() ?? null);
          stopSync = startOwnTagsSync();
          return keptA + keptB;
        };

        // Initial clean boot and initial sync so both logins have their starting copy.
        boot(false, false);
        disk.delayWrites = false;
        await loadOwnTags(ANNA, { force: true });
        await loadOwnTags(BEN, { force: true, openSide: true });
        await tick(15);
        await flushOwnTagsStorage();

        // Enable delays and faults for the fuzz steps.
        servers[ANNA].delayNet = true;
        servers[BEN].delayNet = true;
        disk.delayWrites = dirtyCrashRound;

        const steps = 14 + rng.int(10);
        for (let step = 0; step < steps; step++) {
          fakeNow += 2_000;
          const login = rng.pick(LOGINS);
          const server = servers[login];
          const expected = oracle[login];
          const action = rng.int(16);

          if (rng.chance(0.5)) disk.drainOne();
          if (rng.chance(0.5)) servers[ANNA].drainOne();
          if (rng.chance(0.5)) servers[BEN].drainOne();
          await tick(4);

          const pendingOf = (id: string) => {
            const mem = useKeywordsStore.getState().ownEntries[id]?.pending ?? [];
            if (useKeywordsStore.getState().hydrated) return mem;
            const raw = disk.data.get(OWN_TAGS_KEY);
            if (!raw) return mem;
            try {
              const parsed = JSON.parse(raw) as Record<string, Array<{ pending?: typeof mem }>>;
              return [...(parsed[id]?.flatMap((r) => r.pending ?? []) ?? []), ...mem];
            } catch {
              return mem;
            }
          };

          const visibleIds = new Set(useKeywordsStore.getState().ownTagsFor(login).map((t) => t.id));
          const visibleExpected = expected.filter((t) => visibleIds.has(t.id));

          if (action === 0 && expected.length < 7) {
            // Phone adds a tag (sometimes with loseNextAnswer so Device 2 can delete it while Phone still thinks it's pending!).
            const id = `t${nextTagSeq++}`;
            const color = rng.pick(COLORS);
            const kw: KeywordDef = { id, label: `Tag ${id}`, color };
            const lose = rng.chance(0.45);
            if (lose) server.loseNextAnswer = true;
            if (useKeywordsStore.getState().add(kw, login)) {
              expected.push({ id, label: kw.label, rawColor: color, visibility: 'show' });
              if (!useKeywordsStore.getState().hydrated) hasUncommittedPreHydration = true;
              trace.push(`s${step} ${login} phone:add ${id} lose=${lose} hydrated=${useKeywordsStore.getState().hydrated}`);
            }
          } else if (action === 1 && visibleExpected.length > 0 && useKeywordsStore.getState().hydrated) {
            // Phone renames a tag without picking a colour (must preserve raw shade/hex & visibility & addedBy).
            const target = rng.pick(visibleExpected);
            const newLabel = `Ren ${nextTagSeq++}`;
            if (useKeywordsStore.getState().update(target.id, { label: newLabel }, login, { colorPicked: false })) {
              target.label = newLabel;
              const webEntry = mustSurviveWeb[login].get(target.id);
              if (webEntry) webEntry.label = newLabel;
              trace.push(`s${step} ${login} phone:rename ${target.id}->${newLabel}`);
            }
          } else if (action === 2 && visibleExpected.length > 0 && useKeywordsStore.getState().hydrated) {
            // Phone explicitly picks a colour different from its current raw colour
            // (including picking base colour `blue` over `blue-dark` or `gray` over `#a1b2c3`).
            const target = rng.pick(visibleExpected);
            const entry = useKeywordsStore.getState().ownEntries[login];
            const phoneRawColor = entry?.stored ? applySharedTagChanges(entry.stored, entry.pending).entries[target.id]?.color : undefined;
            const choices = (['blue', 'gray', 'red', 'green'] as KeywordColor[]).filter((c) => c !== phoneRawColor);
            const picked = rng.pick(choices);
            if (useKeywordsStore.getState().update(target.id, { color: picked }, login, { colorPicked: true })) {
              target.rawColor = picked;
              const webEntry = mustSurviveWeb[login].get(target.id);
              if (webEntry) webEntry.rawColor = picked;
              trace.push(`s${step} ${login} phone:recolor ${target.id}->${picked}`);
            }
          } else if (action === 3 && visibleExpected.length > 0 && useKeywordsStore.getState().hydrated) {
            // Phone changes visibility to a different value without picking a colour.
            const target = rng.pick(visibleExpected);
            const phoneTag = useKeywordsStore.getState().ownTagsFor(login).find((t) => t.id === target.id);
            const curVis = normVis(phoneTag?.visibility);
            const vis = rng.pick(VISIBILITIES.filter((v) => v !== curVis));
            if (useKeywordsStore.getState().update(target.id, { visibility: vis }, login, { colorPicked: false })) {
              target.visibility = vis;
              const webEntry = mustSurviveWeb[login].get(target.id);
              if (webEntry) webEntry.visibility = vis;
              trace.push(`s${step} ${login} phone:vis ${target.id}->${vis}`);
            }
          } else if (action === 4 && visibleExpected.length > 1 && useKeywordsStore.getState().hydrated) {
            // Phone deletes a tag (sometimes with loseNextAnswer so Device 2 can re-create it, or Undo).
            const target = rng.pick(visibleExpected);
            const idx = expected.indexOf(target);
            const entry = useKeywordsStore.getState().ownEntries[login];
            const phoneStored = entry?.stored ? applySharedTagChanges(entry.stored, entry.pending) : null;
            const phoneMade = phoneStored?.entries[target.id]?.made;
            const serverMade = server.namespace?.tags[target.id]?.made;
            const sameGeneration = serverMade === undefined
              || phoneMade === serverMade
              || (typeof phoneMade === 'number' && typeof serverMade === 'number' && phoneMade > serverMade);
            if (rng.chance(0.3) && login === activeLogin && sameGeneration) {
              useToastStore.getState().clearToasts();
              deleteKeywordWithUndo(target.id, (_k, fb) => fb ?? '');
              if (rng.chance(0.5)) {
                server.drainOne();
                await tick(4);
              }
              const undo = useToastStore.getState().toasts.at(-1)?.action;
              if (undo) {
                fakeNow += 2_000;
                undo.onPress();
                if (dirtyCrashRound) mustSurviveWeb[login].delete(target.id);
                // Undo deletes (of: phoneMade) and makes the tag again from Phone's snapshot.
                const snap = phoneStored?.entries[target.id];
                if (snap) {
                  if (typeof snap.label === 'string') target.label = snap.label;
                  if (typeof snap.color === 'string') target.rawColor = snap.color;
                  target.visibility = normVis(snap.visibility);
                  const webEntry = mustSurviveWeb[login].get(target.id);
                  if (webEntry) {
                    webEntry.label = target.label;
                    webEntry.rawColor = target.rawColor;
                    webEntry.visibility = target.visibility;
                  }
                }
                trace.push(`s${step} ${login} phone:del+undo ${target.id}`);
              } else {
                expected.splice(idx, 1);
                mustSurviveWeb[login].delete(target.id);
                trace.push(`s${step} ${login} phone:del(noundo) ${target.id}`);
              }
            } else {
              const lose = rng.chance(0.5);
              if (lose) server.loseNextAnswer = true;
              if (useKeywordsStore.getState().remove(target.id, login)) {
                if (sameGeneration) {
                  expected.splice(idx, 1);
                  mustSurviveWeb[login].delete(target.id);
                }
                trace.push(`s${step} ${login} phone:del ${target.id} lose=${lose} sameGen=${sameGeneration}`);
              }
            }
          } else if (
            action === 5
            && expected.length > 1
            && visibleIds.size === expected.length
            && visibleExpected.length === expected.length
            && useKeywordsStore.getState().ownTagsFor(login).every((t, i) => t.id === expected[i].id)
            && useKeywordsStore.getState().hydrated
            && !orderAmbiguous[login]
          ) {
            // Phone moves a tag up or down.
            const idx = rng.int(expected.length);
            const delta: -1 | 1 = idx === 0 ? 1 : idx === expected.length - 1 ? -1 : rng.chance(0.5) ? 1 : -1;
            const target = expected[idx];
            if (useKeywordsStore.getState().move(target.id, delta, login)) {
              const [moved] = expected.splice(idx, 1);
              expected.splice(idx + delta, 0, moved);
              trace.push(`s${step} ${login} phone:move ${target.id} ${delta}`);
            }
          } else if (action === 6) {
            // SECOND DEVICE: delete a tag currently on the server!
            // If Phone added it and lost the answer (still in Phone's pending with `tried`),
            // BOTH `tried` and `deleted` notes are required so Phone does NOT resurrect it.
            // If Phone is offline and edits it later, it must ALSO stay deleted.
            // Drain any pending network write first half the time so lost-answer adds land on server right before Device 2 deletes them!
            if (rng.chance(0.7)) {
              disk.drainAll();
              await tick(6);
              server.drainAll();
              await tick(6);
            }
            const serverTags = server.namespace ? Object.keys(server.namespace.tags) : [];
            const pending = pendingOf(login);
            const pendingMakeIds = new Set(pending.filter((c) => c.value !== null && !c.edit).map((c) => c.id.toLowerCase()));
            const pendingDelIds = new Set(pending.filter((c) => c.value === null).map((c) => c.id.toLowerCase()));
            // Only skip a local del+undo cycle whose old generation is still on the server;
            // any other tag already on the server with a pending make is a lost-answer add.
            const deletable = serverTags.filter((id) => {
              const folded = id.toLowerCase();
              return !(pendingMakeIds.has(folded) && pendingDelIds.has(folded));
            });
            if (deletable.length > 1) {
              // Prefer deleting a tag still in Phone's pending makes (lost-answer add) to hammer `tried` + `deleted` notes.
              const targetId = deletable.find((id) => pendingMakeIds.has(id.toLowerCase())) ?? rng.pick(deletable);
              fakeNow += 2_000;
              if (device2Apply(server, Math.floor(fakeNow / 1000), (list) => ({ after: list.filter((t) => t.id !== targetId) }))) {
                const oi = expected.findIndex((t) => t.id === targetId);
                if (oi >= 0) expected.splice(oi, 1);
                mustStayDeleted[login].add(targetId);
                mustSurviveWeb[login].delete(targetId);
                trace.push(`s${step} ${login} web:del ${targetId} (hadPendingAdd=${pendingMakeIds.has(targetId.toLowerCase())})`);
              }
            }
          } else if (action === 7) {
            // SECOND DEVICE: re-create a deleted tag with new label/colour/visibility (tests delete `of`!),
            // OR create a brand-new webmail tag with custom hex/shade & addedBy.
            if (rng.chance(0.7)) {
              disk.drainAll();
              await tick(6);
              server.drainAll();
              await tick(6);
            }
            const deletedIds = server.namespace?.deleted ? Object.keys(server.namespace.deleted) : [];
            const pending = pendingOf(login);
            const pendingMakeOrEditIds = new Set(
              pending
                .filter((c) => c.value !== null)
                .map((c) => c.id.toLowerCase()),
            );
            const recreatable = deletedIds.filter((id) => !server.namespace?.tags[id] && !pendingMakeOrEditIds.has(id.toLowerCase()));
            if (recreatable.length > 0 && rng.chance(0.75)) {
              // Prefer re-creating a tag whose delete is still in Phone's pending (lost-answer delete!) to hammer `of`!
              const pendingDelIds = new Set(pending.filter((c) => c.value === null).map((c) => c.id.toLowerCase()));
              const id = recreatable.find((d) => pendingDelIds.has(d.toLowerCase())) ?? rng.pick(recreatable);
              const label = `WebReborn ${nextTagSeq++}`;
              const rawColor = rng.pick(WEB_SHADES);
              const visibility = rng.pick(VISIBILITIES);
              fakeNow += 2_000;
              if (device2Apply(server, Math.floor(fakeNow / 1000), (list) => ({
                after: [...list, { id, label, color: 'blue', visibility }],
                rawPatches: { [id]: { color: rawColor, addedBy: 'web' } },
              }))) {
                const rebuilt: OracleTag = { id, label, rawColor, visibility, addedBy: 'web' };
                const oi = expected.findIndex((t) => t.id === id);
                if (oi >= 0) expected.splice(oi, 1);
                expected.push(rebuilt);
                orderAmbiguous[login] = true;
                mustStayDeleted[login].delete(id);
                mustSurviveWeb[login].set(id, rebuilt);
                trace.push(`s${step} ${login} web:recreate ${id} (hadPendingDel=${pendingDelIds.has(id.toLowerCase())})`);
              }
            } else if (expected.length < 7) {
              const id = `w${nextTagSeq++}`;
              const label = `Web ${id}`;
              const rawColor = rng.pick(WEB_SHADES);
              const visibility = rng.pick(VISIBILITIES);
              fakeNow += 2_000;
              if (device2Apply(server, Math.floor(fakeNow / 1000), (list) => ({
                after: [...list, { id, label, color: 'gray', visibility }],
                rawPatches: { [id]: { color: rawColor, addedBy: 'web' } },
              }))) {
                const created: OracleTag = { id, label, rawColor, visibility, addedBy: 'web' };
                expected.push(created);
                orderAmbiguous[login] = true;
                mustSurviveWeb[login].set(id, created);
                trace.push(`s${step} ${login} web:add ${id}`);
              }
            }
          } else if (action === 8) {
            // SECOND DEVICE: rename, recolour (with shade/hex), or change visibility on a server tag
            // on a field Phone does not currently have a pending edit for (tests concurrent per-field merge!).
            const serverTags = server.namespace ? Object.keys(server.namespace.tags) : [];
            const pending = pendingOf(login);
            const pendingDelOrMake = new Set(pending.filter((c) => !c.edit).map((c) => c.id.toLowerCase()));
            const editable = serverTags.filter((id) => !pendingDelOrMake.has(id.toLowerCase()));
            if (editable.length > 0) {
              const id = rng.pick(editable);
              const pendingFields = new Set(
                pending
                  .filter((c) => c.edit && c.id.toLowerCase() === id.toLowerCase() && c.value)
                  .flatMap((c) => Object.keys(c.value!)),
              );
              const oi = expected.find((t) => t.id === id);
              if (oi) {
                const field = rng.pick(['label', 'color', 'visibility'] as const);
                if (!pendingFields.has(field)) {
                  fakeNow += 2_000;
                  if (field === 'label') {
                    const label = `WebRen ${nextTagSeq++}`;
                    if (device2Apply(server, Math.floor(fakeNow / 1000), (list) => ({
                      after: list.map((t) => (t.id === id ? { ...t, label } : t)),
                    }))) {
                      oi.label = label;
                      trace.push(`s${step} ${login} web:rename ${id}->${label}`);
                    }
                  } else if (field === 'color') {
                    const rawColor = rng.pick(WEB_SHADES);
                    if (device2Apply(server, Math.floor(fakeNow / 1000), (list) => ({
                      after: list.map((t) => (t.id === id ? { ...t, color: 'blue' } : t)),
                      pickedColors: new Set([id]),
                      rawPatches: { [id]: { color: rawColor } },
                    }))) {
                      oi.rawColor = rawColor;
                      trace.push(`s${step} ${login} web:recolor ${id}->${rawColor}`);
                    }
                  } else {
                    const vis = rng.pick(VISIBILITIES);
                    if (device2Apply(server, Math.floor(fakeNow / 1000), (list) => ({
                      after: list.map((t) => (t.id === id ? { ...t, visibility: vis } : t)),
                    }))) {
                      oi.visibility = vis;
                      trace.push(`s${step} ${login} web:vis ${id}->${vis}`);
                    }
                  }
                }
              }
            }
          } else if (action === 9) {
            // Toggle online / offline.
            online = !online;
            servers[ANNA].offline = !online;
            servers[BEN].offline = !online;
            useNetworkStore.setState({ online, connected: online });
            trace.push(`s${step} online=${online}`);
          } else if (action === 10) {
            // Inject a lost answer or dropped write on the next patch.
            if (rng.chance(0.65)) { server.loseNextAnswer = true; trace.push(`s${step} ${login} loseNextAnswer`); }
            else { server.dropNextWrite = true; trace.push(`s${step} ${login} dropNextWrite`); }
          } else if (action === 11) {
            // Switch active login.
            activeLogin = activeLogin === ANNA ? BEN : ANNA;
            useAccountStore.setState({ activeAccountId: activeLogin });
            useAuthStore.setState({
              activeAccountId: activeLogin,
              session: sessionConfirmed ? ({ username: activeLogin, accounts: {} } as never) : null,
            });
            trace.push(`s${step} switch->${activeLogin}`);
          } else if (action === 12) {
            // Toggle cached unconfirmed session vs confirmed session.
            sessionConfirmed = !sessionConfirmed;
            useAuthStore.setState({
              session: sessionConfirmed ? ({ username: activeLogin, accounts: {} } as never) : null,
            });
            trace.push(`s${step} confirmed=${sessionConfirmed}`);
          } else if (action === 13) {
            // App kill!
            // - In dirtyCrashRound: drop uncommitted disk writes (writes that never hit flash) AND
            //   leave open in-flight server requests on the wire to arrive AFTER the next boot!
            // - In exact-oracle rounds: flush committed flash writes before kill, AND still leave
            //   open in-flight server requests on the wire 50% of the time so they arrive AFTER boot!
            if (dirtyCrashRound) {
              droppedDirtyWrite = true;
              const slowRead = rng.chance(0.5);
              const kept = boot(slowRead, true);
              trace.push(`s${step} DIRTY-KILL slowRead=${slowRead} openWrites=${kept}`);
              if (rng.chance(0.7)) {
                servers[ANNA].drainDeadWrites();
                servers[BEN].drainDeadWrites();
              }
            } else {
              if (hasUncommittedPreHydration && !useKeywordsStore.getState().hydrated) {
                disk.drainAll();
                await useKeywordsStore.getState().hydrate();
              }
              hasUncommittedPreHydration = false;
              if (useKeywordsStore.getState().hydrated) {
                disk.drainAll();
                await flushOwnTagsStorage();
              }
              const slowRead = rng.chance(0.5);
              const keepOpenWrites = rng.chance(0.5);
              const kept = boot(slowRead, keepOpenWrites);
              trace.push(`s${step} KILL slowRead=${slowRead} openWrites=${kept}`);
              // Let any open write from the dead process arrive on the server after reboot!
              if (kept > 0) {
                servers[ANNA].drainDeadWrites();
                servers[BEN].drainDeadWrites();
              }
            }
            if (disk.delayReads) {
              void loadOwnTags(ANNA, { force: true });
              void loadOwnTags(BEN, { force: true, openSide: true });
            }
          } else if (action === 14 && !disk.bootFirstReadDone && rng.chance(0.35)) {
            // Cold-start forgetOwnTagsForLogin(keepUnsent: true) while disk read is still in flight.
            void forgetOwnTagsForLogin(login, { keepUnsent: true });
            trace.push(`s${step} ${login} forget(keepUnsent)`);
          } else if (action === 15 && round % 9 === 0 && !annaForgottenClean && step === steps - 1 && !dirtyCrashRound) {
            // Server replacement forget before/during hydration on ANNA.
            annaForgottenClean = true;
            if (hasUncommittedPreHydration && !useKeywordsStore.getState().hydrated) {
              disk.drainAll();
              await useKeywordsStore.getState().hydrate();
            }
            hasUncommittedPreHydration = false;
            disk.drainAll();
            await flushOwnTagsStorage();
            boot(true, false);
            const forgetP = forgetOwnTagsServerState(ANNA, 'a');
            servers[ANNA].namespace = null;
            oracle[ANNA] = [];
            mustStayDeleted[ANNA].clear();
            mustSurviveWeb[ANNA].clear();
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
        for (let pass = 0; pass < 4; pass++) {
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

        // INVARIANTS 3–6: For both logins on their separate servers, check pending, full field-by-field parity
        // (name, colour, order, visibility, addedBy, customX), and multi-device rules.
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

          // App visible tags match server tags on EVERY field: id, label, colour, visibility, AND order!
          expect(
            useKeywordsStore.getState().ownTagsFor(login).map((t) => [t.id, t.label, t.color, normVis(t.visibility)]),
            `round ${round} ${login}: app tags diverge from server`,
          ).toEqual(actualDefs.map((t) => [t.id, t.label, t.color, normVis(t.visibility)]));

          // Multi-device invariants hold EVEN on dirty-crash rounds:
          // (a) Tags deleted by Device 2 after a committed/tried add must NEVER be resurrected.
          for (const deletedId of mustStayDeleted[login]) {
            expect(
              stored.entries[deletedId],
              `round ${round} ${login}: deleted tag ${deletedId} was resurrected!\ntrace:\n${trace.join('\n')}`,
            ).toBeUndefined();
          }
          // (b) Tags re-created by Device 2 after a deleted `of` must survive with their exact fields.
          for (const [id, webTag] of mustSurviveWeb[login]) {
            const actual = stored.entries[id];
            expect(
              actual,
              `round ${round} ${login}: webmail-created tag ${id} was lost/deleted!\ntrace:\n${trace.join('\n')}`,
            ).toBeDefined();
            if (!droppedDirtyWrite) {
              expect(
                { label: actual?.label, rawColor: actual?.color, visibility: normVis(actual?.visibility), addedBy: actual?.addedBy },
                `round ${round} ${login}: webmail tag ${id} fields corrupted\ntrace:\n${trace.join('\n')}`,
              ).toEqual({
                label: webTag.label,
                rawColor: webTag.rawColor,
                visibility: webTag.visibility,
                addedBy: webTag.addedBy,
              });
            }
          }

          // On exact-oracle rounds (all disk writes committed before kills), compare EVERY field against oracle!
          if (!droppedDirtyWrite) {
            const actualFields = actualDefs.map((t) => ({
              id: t.id,
              label: t.label,
              rawColor: stored.entries[t.id]?.color,
              visibility: normVis(stored.entries[t.id]?.visibility),
              addedBy: stored.entries[t.id]?.addedBy,
              customX: stored.entries[t.id]?.customX,
            }));
            const expectedFields = expected.map((t) => ({
              id: t.id,
              label: t.label,
              rawColor: t.rawColor,
              visibility: t.visibility,
              addedBy: t.addedBy,
              customX: t.customX,
            }));
            if (orderAmbiguous[login]) {
              // When Device 2 added/re-created tags concurrently with phone adds, compare by id across every field.
              const byId = (arr: typeof actualFields) => [...arr].sort((a, b) => a.id.localeCompare(b.id));
              expect(
                byId(actualFields),
                `round ${round} ${login}: server fields diverge from oracle\nentries=${JSON.stringify(stored.entries)}\ntrace:\n${trace.join('\n')}`,
              ).toEqual(byId(expectedFields));
            } else {
              // Exact order AND exact fields (name, raw colour, visibility, addedBy, customX)!
              expect(
                actualFields,
                `round ${round} ${login}: server tags/order/fields diverge from oracle\nentries=${JSON.stringify(stored.entries)}\ntrace:\n${trace.join('\n')}`,
              ).toEqual(expectedFields);
            }
          }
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
