import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../api/sieve', () => ({
  createSieveScript: vi.fn(),
  getSieveAccountId: vi.fn(() => 'own'),
  getSieveCapabilities: vi.fn(() => null),
  getSieveScriptContent: vi.fn(),
  getSieveScripts: vi.fn(),
  isSieveSupported: vi.fn(() => true),
  updateSieveScript: vi.fn(),
  validateSieveScript: vi.fn(async () => ({ isValid: true })),
}));

import * as sieve from '../../api/sieve';
import { FiltersLoginChangedError } from '../../api/sieve-rules';
import { generateScript } from '../../lib/sieve/generator';
import type { FilterRule } from '../../lib/sieve/types';
import {
  readWebmailFixture as webmailFixture,
  readWebmailResave as webmailResave,
  STALWART_EXTENSIONS,
} from '../../lib/sieve/__tests__/fixtures/webmail';
import {
  isVacationIncludedInFilters, readVacationFilters, syncVacationWithFilters, useFilterStore,
} from '../filter-store';

const api = vi.mocked(sieve);

function makeRule(overrides: Partial<FilterRule> = {}): FilterRule {
  return {
    id: 'rule-1',
    name: 'Test Rule',
    enabled: true,
    matchType: 'all',
    conditions: [{ field: 'from', comparator: 'contains', value: 'a@example.com' }],
    actions: [{ type: 'move', value: 'Archive' }],
    stopProcessing: false,
    ...overrides,
  };
}

function serveScript(rules: FilterRule[]) {
  api.getSieveScripts.mockResolvedValue([{ id: 's1', name: 'filters', blobId: 'b1', isActive: true }]);
  api.getSieveScriptContent.mockResolvedValue(generateScript(rules));
}

const WITH_INCLUDE = {
  implementation: 'test', maxSizeScript: 100000, sieveExtensions: ['fileinto', 'include'],
  notificationMethods: [], externalLists: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getSieveAccountId.mockReturnValue('own');
  api.isSieveSupported.mockReturnValue(true);
  api.getSieveCapabilities.mockReturnValue(null);
  useFilterStore.getState().clearState();
});

describe('filter-store account selection', () => {
  it('loads the own Sieve account by default', async () => {
    serveScript([makeRule()]);
    await useFilterStore.getState().selectAccount(null);

    const s = useFilterStore.getState();
    expect(s.selectedAccountId).toBe('own');
    expect(api.getSieveScripts).toHaveBeenCalledWith('own');
    expect(api.getSieveScriptContent).toHaveBeenCalledWith('b1', 'own');
    expect(s.rules).toHaveLength(1);
  });

  it('loads a shared account and drops the previous account\'s script first', async () => {
    useFilterStore.setState({ rules: [makeRule()], activeScriptId: 'old', isOpaque: true, rawScript: 'x' });
    api.getSieveScripts.mockResolvedValue([]);

    await useFilterStore.getState().selectAccount('team');

    const s = useFilterStore.getState();
    expect(api.isSieveSupported).toHaveBeenCalledWith('team');
    expect(api.getSieveScripts).toHaveBeenCalledWith('team');
    expect(s.selectedAccountId).toBe('team');
    expect(s.rules).toEqual([]);
    expect(s.activeScriptId).toBeNull();
    expect(s.isOpaque).toBe(false);
  });

  it('reports an account without Sieve as unsupported', async () => {
    api.isSieveSupported.mockReturnValue(false);
    await useFilterStore.getState().selectAccount('team');
    expect(useFilterStore.getState().isSupported).toBe(false);
    expect(api.getSieveScripts).not.toHaveBeenCalled();
  });

  it('saves and validates into the selected account', async () => {
    serveScript([makeRule()]);
    await useFilterStore.getState().selectAccount('team');

    await useFilterStore.getState().saveFilters();
    expect(api.updateSieveScript).toHaveBeenCalledWith('s1', expect.any(String), true, 'team');

    await useFilterStore.getState().validateScript('keep;');
    expect(api.validateSieveScript).toHaveBeenCalledWith('keep;', 'team');
  });

  it('keeps the loaded filters when a save fails, without calling them unavailable', async () => {
    serveScript([makeRule()]);
    await useFilterStore.getState().selectAccount(null);
    api.updateSieveScript.mockRejectedValueOnce(new Error('invalid script'));

    await expect(useFilterStore.getState().saveFilters()).rejects.toThrow('invalid script');
    expect(useFilterStore.getState()).toMatchObject({ error: null, isSaving: false });
    expect(useFilterStore.getState().rules).toHaveLength(1);
  });

  it('creates the script in the selected account when it has none', async () => {
    api.getSieveScripts.mockResolvedValue([]);
    api.createSieveScript.mockResolvedValue({ id: 'new', name: 'filters', blobId: 'b', isActive: true });
    await useFilterStore.getState().selectAccount('team');

    await useFilterStore.getState().saveFilters();
    expect(api.createSieveScript).toHaveBeenCalledWith('filters', expect.any(String), true, 'team');
  });

  it('ignores a reply for an account the user already switched away from', async () => {
    let releaseTeam: (v: unknown) => void = () => {};
    api.getSieveScripts.mockImplementation(async (accountId?: string) => {
      if (accountId === 'team') {
        await new Promise((r) => { releaseTeam = r; });
        return [{ id: 'team-script', name: 'filters', blobId: 'bt', isActive: true }];
      }
      return [];
    });

    const teamLoad = useFilterStore.getState().selectAccount('team');
    await useFilterStore.getState().selectAccount(null);
    releaseTeam(undefined);
    await teamLoad;

    const s = useFilterStore.getState();
    expect(s.selectedAccountId).toBe('own');
    expect(s.activeScriptId).toBeNull();
    expect(api.getSieveScriptContent).not.toHaveBeenCalled();
  });
});

describe('filter changes right after each other', () => {
  const rules = [makeRule({ id: 'a', name: 'A' }), makeRule({ id: 'b', name: 'B' })];
  const enabledIn = (call: number) => JSON.parse(
    /@metadata:begin\n(.*)\n/.exec(api.updateSieveScript.mock.calls[call][1])![1],
  ).rules.map((r: FilterRule) => r.enabled);

  /** Switches both rules off; the first save stays open until it is settled here. */
  async function toggleBoth() {
    serveScript(rules);
    await useFilterStore.getState().selectAccount(null);
    let settle!: { resolve: () => void; reject: (error: Error) => void };
    api.updateSieveScript.mockImplementationOnce(() => new Promise<void>((resolve, reject) => { settle = { resolve, reject }; }));
    const { toggleRule, saveFilters } = useFilterStore.getState();
    toggleRule('a');
    const first = saveFilters().catch(() => { toggleRule('a'); });
    toggleRule('b');
    const second = saveFilters();
    await vi.waitFor(() => expect(settle).toBeDefined());
    expect(api.updateSieveScript).toHaveBeenCalledTimes(1);
    return { settle, done: Promise.all([first, second]) };
  }

  it('are saved one after the other, the last one with everything', async () => {
    const { settle, done } = await toggleBoth();
    settle.resolve();
    await done;
    expect(api.updateSieveScript).toHaveBeenCalledTimes(2);
    expect(enabledIn(1)).toEqual([false, false]);
    expect(useFilterStore.getState().isSaving).toBe(false);
  });

  it('leave out what a failed save put back', async () => {
    const { settle, done } = await toggleBoth();
    settle.reject(new Error('down'));
    await done;
    expect(enabledIn(1)).toEqual([true, false]);
  });

  it('stay in their account when another one is opened meanwhile', async () => {
    const { settle, done } = await toggleBoth();
    serveScript([makeRule({ id: 't', name: 'Team' })]);
    await useFilterStore.getState().selectAccount('team');
    settle.resolve();
    await done;
    expect(api.updateSieveScript.mock.calls[1][3]).toBe('own');
    expect(enabledIn(1)).toEqual([false, false]);
    expect(useFilterStore.getState().rules.map((r) => r.id)).toEqual(['t']);
  });
});

describe('filter-store and the server vacation script', () => {
  it('keeps an active server vacation script by including it', async () => {
    api.getSieveCapabilities.mockReturnValue(WITH_INCLUDE);
    api.getSieveScripts.mockResolvedValue([
      { id: 's1', name: 'filters', blobId: 'b1', isActive: false },
      { id: 'v1', name: 'vacation', blobId: 'bv', isActive: true },
    ]);
    api.getSieveScriptContent.mockResolvedValue(generateScript([makeRule()]));

    await useFilterStore.getState().selectAccount(null);
    expect(useFilterStore.getState().activeScriptId).toBe('s1');
    expect(useFilterStore.getState().includeVacation).toBe(true);

    await useFilterStore.getState().saveFilters();
    expect(api.updateSieveScript.mock.calls[0][1]).toContain('include :personal :optional "vacation";');
  });

  it('saves a webmail script that includes the vacation script unchanged', async () => {
    const script = webmailFixture('vacation-include.sieve');
    api.getSieveCapabilities.mockReturnValue(WITH_INCLUDE);
    api.getSieveScripts.mockResolvedValue([
      { id: 's1', name: 'filters', blobId: 'b1', isActive: true },
      { id: 'v1', name: 'vacation', blobId: 'bv', isActive: false },
    ]);
    api.getSieveScriptContent.mockResolvedValue(script);

    await useFilterStore.getState().selectAccount(null);
    await useFilterStore.getState().saveFilters();
    expect(api.updateSieveScript).toHaveBeenCalledWith('s1', script, true, 'own');
  });

  describe('syncVacationWithFilters', () => {
    function serve(vacationActive: boolean, filtersActive: boolean, includeVacation = false) {
      api.getSieveCapabilities.mockReturnValue(WITH_INCLUDE);
      api.getSieveScripts.mockResolvedValue([
        { id: 's1', name: 'filters', blobId: 'b1', isActive: filtersActive },
        { id: 'v1', name: 'vacation', blobId: 'bv', isActive: vacationActive },
      ]);
      api.getSieveScriptContent.mockResolvedValue(generateScript([makeRule()], undefined, { includeVacation }));
    }

    it('re-activates the filters with an include when the vacation script took over', async () => {
      serve(true, false);
      await syncVacationWithFilters(true);
      expect(api.updateSieveScript).toHaveBeenCalledTimes(1);
      const [id, content, activate, accountId] = api.updateSieveScript.mock.calls[0];
      expect(id).toBe('s1');
      expect(content).toContain('include :personal :optional "vacation";');
      expect(activate).toBe(true);
      expect(accountId).toBe('own');
    });

    it('drops the include when the auto-reply is turned off', async () => {
      serve(false, true, true);
      await syncVacationWithFilters(false, 'team');
      expect(api.updateSieveScript).toHaveBeenCalledTimes(1);
      expect(api.updateSieveScript.mock.calls[0][1]).not.toContain('include');
      expect(api.updateSieveScript.mock.calls[0][3]).toBe('team');
    });

    it('keeps the sections plugins manage', async () => {
      const text = '# BEGIN tabs (managed by Tabs)\nif header :contains "Subject" "Sale" {\n    fileinto "Offers";\n}\n# END tabs';
      serve(false, true);
      api.getSieveScriptContent.mockResolvedValue(generateScript([makeRule()], undefined, {
        includeVacation: true, pluginSections: [{ id: 'tabs', text, requires: ['fileinto'] }],
      }));
      await syncVacationWithFilters(false);
      expect(api.updateSieveScript.mock.calls[0][1]).toContain(text);
    });

    // The client here serves no login (it never connected), as after a
    // switch to a login that is still connecting.
    it('writes nothing once the client serves another login than the vacation was saved in', async () => {
      serve(true, false);
      await expect(syncVacationWithFilters(true, undefined, undefined, undefined, undefined, 'me@example.org@mail.example.org'))
        .rejects.toThrow(FiltersLoginChangedError);
      expect(api.updateSieveScript).not.toHaveBeenCalled();

      await syncVacationWithFilters(true, undefined, undefined, undefined, undefined, null);
      expect(api.updateSieveScript).toHaveBeenCalledTimes(1);
    });

    it('leaves the scripts alone when the filters are still active', async () => {
      serve(false, true);
      await syncVacationWithFilters(true);
      await syncVacationWithFilters(false);
      expect(api.updateSieveScript).not.toHaveBeenCalled();
    });

    it('does nothing on servers without the include extension', async () => {
      serve(true, false);
      api.getSieveCapabilities.mockReturnValue(null);
      await syncVacationWithFilters(true);
      expect(api.updateSieveScript).not.toHaveBeenCalled();
    });

    it('reports the auto-reply as on while the filters include it', async () => {
      serve(false, true, true);
      expect(await isVacationIncludedInFilters()).toBe(true);
      serve(false, true);
      expect(await isVacationIncludedInFilters()).toBe(false);
    });

    // Stalwart 1.2+ (#307): "managed" stays included while the auto-reply is
    // off, for the server's own rules, so its include must not read as on.
    function serveManaged(content: string) {
      api.getSieveCapabilities.mockReturnValue(WITH_INCLUDE);
      api.getSieveScripts.mockResolvedValue([
        { id: 's1', name: 'filters', blobId: 'b1', isActive: true },
        { id: 'm1', name: 'managed', blobId: 'bm', isActive: false },
      ]);
      api.getSieveScriptContent.mockResolvedValue(content);
    }

    it('does not report the auto-reply as on for the include of Stalwart\'s managed script', async () => {
      serveManaged(generateScript([makeRule()], undefined, { includeVacation: true, vacationScriptName: 'managed' }));
      expect(await isVacationIncludedInFilters()).toBe(false);
      expect((await readVacationFilters()).includesVacation).toBe(false);
    });

    it('reads the auto-reply as off after switching it off writes the managed include', async () => {
      // Filters without the include: switching off adds it, for the server's rules ...
      serveManaged(generateScript([makeRule()]));
      await syncVacationWithFilters(false);
      expect(api.updateSieveScript).toHaveBeenCalledTimes(1);
      const written = api.updateSieveScript.mock.calls[0][1] as string;
      expect(written).toContain('include :personal :optional "managed";');
      // ... and the next load reads the reply as off all the same.
      serveManaged(written);
      expect((await readVacationFilters()).includesVacation).toBe(false);
    });

    it('leaves the managed include alone when the auto-reply is switched off again', async () => {
      serveManaged(generateScript([makeRule()], undefined, { includeVacation: true, vacationScriptName: 'managed' }));
      await syncVacationWithFilters(false);
      expect(api.updateSieveScript).not.toHaveBeenCalled();
    });

    it('still reports the auto-reply as on while the filters include the legacy vacation script', async () => {
      serve(false, true, true);
      expect((await readVacationFilters()).includesVacation).toBe(true);
    });

    it('goes by the legacy include next to the managed script only while the server has the legacy script', async () => {
      const legacy = generateScript([makeRule()], undefined, { includeVacation: true, vacationScriptName: 'vacation' });
      serveManaged(legacy);
      expect((await readVacationFilters()).includesVacation).toBe(false);

      api.getSieveScripts.mockResolvedValue([
        { id: 's1', name: 'filters', blobId: 'b1', isActive: true },
        { id: 'm1', name: 'managed', blobId: 'bm', isActive: false },
        { id: 'v1', name: 'vacation', blobId: 'bv', isActive: false },
      ]);
      expect((await readVacationFilters()).includesVacation).toBe(true);
    });

    it('reads a script that includes both as off while VacationResponse is off', async () => {
      serveManaged(`${generateScript([makeRule()], undefined, { includeVacation: true, vacationScriptName: 'managed' })}
include :personal :optional "vacation";
`);
      expect((await readVacationFilters()).includesVacation).toBe(false);
      await syncVacationWithFilters(false);
      expect(api.updateSieveScript).not.toHaveBeenCalled();
    });
  });
});

describe('saving scripts the webmail wrote', () => {
  it('keeps folder ids, forward copies and the flag order', async () => {
    const script = webmailFixture('folder-targets.sieve');
    api.getSieveCapabilities.mockReturnValue({
      ...WITH_INCLUDE,
      sieveExtensions: ['fileinto', 'copy', 'imap4flags', 'mailbox', 'mailboxid'],
    });
    api.getSieveScripts.mockResolvedValue([{ id: 's1', name: 'filters', blobId: 'b1', isActive: true }]);
    api.getSieveScriptContent.mockResolvedValue(script);

    await useFilterStore.getState().selectAccount(null);
    await useFilterStore.getState().saveFilters();
    expect(api.updateSieveScript).toHaveBeenCalledWith('s1', script, true, 'own');
  });

  it('keeps the spam guard, its opt-in, the vacation include and external rules', async () => {
    const script = webmailFixture('stalwart-full.sieve');
    api.getSieveCapabilities.mockReturnValue({ ...WITH_INCLUDE, sieveExtensions: STALWART_EXTENSIONS });
    api.getSieveScripts.mockResolvedValue([
      { id: 's1', name: 'filters', blobId: 'b1', isActive: true },
      { id: 'v1', name: 'vacation', blobId: 'bv', isActive: false },
    ]);
    api.getSieveScriptContent.mockResolvedValue(script);

    await useFilterStore.getState().selectAccount(null);
    expect(useFilterStore.getState().rules.find((r) => r.id === 'spam')?.includeSpam).toBe(true);

    await useFilterStore.getState().saveFilters();
    expect(api.updateSieveScript).toHaveBeenCalledWith('s1', webmailResave('stalwart-full.sieve'), true, 'own');
  });

  it('keeps the rule data through an edit on the phone', async () => {
    const script = webmailFixture('stalwart-full.sieve');
    api.getSieveCapabilities.mockReturnValue({ ...WITH_INCLUDE, sieveExtensions: STALWART_EXTENSIONS });
    api.getSieveScripts.mockResolvedValue([{ id: 's1', name: 'filters', blobId: 'b1', isActive: true }]);
    api.getSieveScriptContent.mockResolvedValue(script);

    await useFilterStore.getState().selectAccount(null);
    useFilterStore.getState().toggleRule('big');
    useFilterStore.getState().toggleRule('big');
    useFilterStore.getState().reorderRules(['vip', 'invoices', 'fwd', 'spam', 'big']);
    useFilterStore.getState().reorderRules(['invoices', 'vip', 'fwd', 'spam', 'big']);
    await useFilterStore.getState().saveFilters();
    expect(api.updateSieveScript.mock.calls[0][1]).toBe(webmailResave('stalwart-full.sieve'));
  });

  // #1152: webmail 1.13+ writes version 2 for rule periods and the vacation
  // card's forwarding and audience. Read as raw Sieve, "Reset to visual
  // builder" wiped them; a save must keep them byte for byte.
  it('edits a version 2 script and keeps periods, forwarding and audience', async () => {
    const script = webmailFixture('period-forward-audience.sieve');
    api.getSieveCapabilities.mockReturnValue({ ...WITH_INCLUDE, sieveExtensions: STALWART_EXTENSIONS });
    api.getSieveScripts.mockResolvedValue([
      { id: 's1', name: 'filters', blobId: 'b1', isActive: true },
      { id: 'v1', name: 'vacation', blobId: 'bv', isActive: false },
    ]);
    api.getSieveScriptContent.mockResolvedValue(script);

    await useFilterStore.getState().selectAccount(null);
    const s = useFilterStore.getState();
    expect(s.isOpaque).toBe(false);
    expect(s.rules.map((r) => r.activeFrom)).toEqual(['2026-11-02T07:00:00.000Z', '2026-12-01T00:00:00.000Z']);
    expect(s.vacationForward?.to).toBe('backup@example.org');
    expect(s.vacationAudience?.only).toBe('internal');

    await useFilterStore.getState().saveFilters();
    expect(api.updateSieveScript).toHaveBeenCalledWith('s1', script, true, 'own');
  });

  it('keeps the forwarding and audience when the auto-reply is switched off on the phone', async () => {
    const script = webmailFixture('period-forward-audience.sieve');
    api.getSieveCapabilities.mockReturnValue({ ...WITH_INCLUDE, sieveExtensions: STALWART_EXTENSIONS });
    api.getSieveScripts.mockResolvedValue([
      { id: 's1', name: 'filters', blobId: 'b1', isActive: true },
      { id: 'v1', name: 'vacation', blobId: 'bv', isActive: false },
    ]);
    api.getSieveScriptContent.mockResolvedValue(script);

    await syncVacationWithFilters(false);
    const written = api.updateSieveScript.mock.calls[0][1] as string;
    expect(written).not.toContain('include :personal');
    expect(written).toContain('# Vacation forwarding');
    expect(written).toContain('"vacationAudience":{"only":"internal","domains":["example.org","example.com"]}');
    expect(written).toContain('"activeUntil":"2026-11-13T17:30:00.000Z"');
  });

  it('keeps the remembered forwarding of a version 1 script', async () => {
    const script = webmailFixture('forward-off.sieve');
    api.getSieveCapabilities.mockReturnValue({ ...WITH_INCLUDE, sieveExtensions: STALWART_EXTENSIONS });
    api.getSieveScripts.mockResolvedValue([{ id: 's1', name: 'filters', blobId: 'b1', isActive: true }]);
    api.getSieveScriptContent.mockResolvedValue(script);

    await useFilterStore.getState().selectAccount(null);
    await useFilterStore.getState().saveFilters();
    expect(api.updateSieveScript).toHaveBeenCalledWith('s1', script, true, 'own');
  });
});

describe('readVacationFilters', () => {
  it('reports the stored forwarding and audience and what the server can run', async () => {
    api.getSieveCapabilities.mockReturnValue({ ...WITH_INCLUDE, sieveExtensions: STALWART_EXTENSIONS });
    api.getSieveScripts.mockResolvedValue([
      { id: 's1', name: 'filters', blobId: 'b1', isActive: true },
      { id: 'v1', name: 'vacation', blobId: 'bv', isActive: false },
    ]);
    api.getSieveScriptContent.mockResolvedValue(webmailFixture('period-forward-audience.sieve'));

    const filters = await readVacationFilters();
    expect(filters).toMatchObject({
      includesVacation: true,
      forward: { enabled: true, to: 'backup@example.org', keepCopy: false },
      forwardAvailable: true,
      audience: { only: 'internal', domains: ['example.org', 'example.com'] },
      audienceAvailable: true,
      notRunning: false,
    });
  });

  it('counts the most forwards the filter rules give one message, for the limit of the forwarding', async () => {
    api.getSieveCapabilities.mockReturnValue({ ...WITH_INCLUDE, sieveExtensions: STALWART_EXTENSIONS });
    api.getSieveScripts.mockResolvedValue([{ id: 's1', name: 'filters', blobId: 'b1', isActive: true }]);
    const forward = { type: 'forward' as const, value: 'x@example.org' };
    api.getSieveScriptContent.mockResolvedValue(generateScript([
      makeRule({ id: 'a', actions: [forward] }),
      makeRule({ id: 'b', actions: [forward] }),
    ]));
    expect((await readVacationFilters()).otherForwards).toBe(2);
  });

  it('sets up forwarding in the vacation period, creating the script when there is none', async () => {
    api.getSieveCapabilities.mockReturnValue({ ...WITH_INCLUDE, sieveExtensions: STALWART_EXTENSIONS });
    api.getSieveScripts.mockResolvedValue([{ id: 'v1', name: 'vacation', blobId: 'bv', isActive: true }]);
    api.createSieveScript.mockResolvedValue({ id: 'new', name: 'filters', blobId: 'b', isActive: true });

    await syncVacationWithFilters(
      true, undefined, { enabled: true, to: 'backup@example.org', keepCopy: true },
      undefined, { from: '2026-11-02T00:00:00Z', until: null },
    );
    const [name, content, activate] = api.createSieveScript.mock.calls[0];
    expect(name).toBe('filters');
    expect(activate).toBe(true);
    expect(content).toContain('"vacationForward":{"enabled":true,"to":"backup@example.org","keepCopy":true,"activeFrom":"2026-11-02T00:00:00Z"}');
    expect(content).toContain('    redirect :copy "backup@example.org";');
  });
});

describe('deleteRuleNow', () => {
  const a = makeRule({ id: 'a', name: 'A' });
  const b = makeRule({ id: 'b', name: 'B' });

  it('deletes and saves at once, and Undo puts the rule back where it was and saves again', async () => {
    serveScript([a, b]);
    await useFilterStore.getState().selectAccount(null);
    api.updateSieveScript.mockResolvedValue(undefined);

    const undo = await useFilterStore.getState().deleteRuleNow('a');
    expect(useFilterStore.getState().rules.map((r) => r.id)).toEqual(['b']);
    expect(api.updateSieveScript).toHaveBeenCalledTimes(1);
    expect(api.updateSieveScript.mock.calls[0][1]).not.toContain('"A"');

    expect(await undo!()).toBe(true);
    expect(useFilterStore.getState().rules.map((r) => r.id)).toEqual(['a', 'b']);
    expect(api.updateSieveScript).toHaveBeenCalledTimes(2);
    expect(api.updateSieveScript.mock.calls[1][1]).toContain('A');
    // Once undone there is nothing left to undo.
    expect(await undo!()).toBe(false);
    expect(api.updateSieveScript).toHaveBeenCalledTimes(2);
  });

  it('Undo brings back that rule alone and keeps what changed since', async () => {
    const c = makeRule({ id: 'c', name: 'C' });
    serveScript([a, b, c]);
    await useFilterStore.getState().selectAccount(null);
    api.updateSieveScript.mockResolvedValue(undefined);
    const undo = await useFilterStore.getState().deleteRuleNow('b');

    useFilterStore.getState().toggleRule('c');
    useFilterStore.getState().addRule(makeRule({ id: 'd', name: 'D' }));
    await useFilterStore.getState().saveFilters();
    expect(await undo!()).toBe(true);
    expect(useFilterStore.getState().rules.map((r) => [r.id, r.enabled]))
      .toEqual([['a', true], ['b', true], ['c', false], ['d', true]]);
  });

  it('keeps the rule when the save fails', async () => {
    serveScript([a, b]);
    await useFilterStore.getState().selectAccount(null);
    api.updateSieveScript.mockRejectedValueOnce(new Error('down'));
    await expect(useFilterStore.getState().deleteRuleNow('a')).rejects.toThrow('down');
    expect(useFilterStore.getState().rules.map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('Undo waits for filters that are being loaded and never saves the rule as the only one', async () => {
    serveScript([a, b]);
    await useFilterStore.getState().selectAccount(null);
    api.updateSieveScript.mockResolvedValue(undefined);
    const undo = await useFilterStore.getState().deleteRuleNow('a');

    // The page is left and opened again: first the load fails, then it works.
    api.getSieveScriptContent.mockRejectedValueOnce(new Error('offline'));
    let loading = useFilterStore.getState().selectAccount(null);
    await expect(undo!()).rejects.toThrow('offline');
    await loading;
    expect(api.updateSieveScript).toHaveBeenCalledTimes(1);

    serveScript([b]);
    loading = useFilterStore.getState().selectAccount(null);
    expect(await undo!()).toBe(true);
    await loading;
    expect(useFilterStore.getState().rules.map((r) => r.id)).toEqual(['a', 'b']);
    expect(api.updateSieveScript.mock.calls[1][1]).toContain('"id":"b"');
  });

  it("does not undo into another account's filters", async () => {
    serveScript([a, b]);
    await useFilterStore.getState().selectAccount(null);
    api.updateSieveScript.mockResolvedValue(undefined);
    const undo = await useFilterStore.getState().deleteRuleNow('a');
    serveScript([b]);
    await useFilterStore.getState().selectAccount('team');
    expect(await undo!()).toBe(false);
    expect(api.updateSieveScript).toHaveBeenCalledTimes(1);
  });
});
