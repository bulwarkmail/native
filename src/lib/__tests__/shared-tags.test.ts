import { describe, it, expect } from 'vitest';
import {
  EMPTY_SHARED_TAGS,
  applySharedTagChanges,
  keywordColorFromPalette,
  listWithChanges,
  markTried,
  mergeSharedTags,
  ownDefinitions,
  ownTagChanges,
  parseSharedTags,
  planSharedTagsSave,
  positionsFor,
  readSharedTags,
  rebaseChanges,
  restoreTagChanges,
  settleChanges,
  sharedDefinitions,
  storedFromList,
  unmarkTried,
  type SharedTagChange,
  type StoredSharedTags,
} from '../shared-tags';
import { MetadataTooLargeError } from '../../api/bulwark-metadata';

const MAP = {
  tags: {
    urgent: { label: 'Urgent', color: 'red' },
    other: { label: 'Other', color: 'chartreuse', icon: 'flame' },
  },
  note: 'kept',
};

describe('readSharedTags', () => {
  it("reads the map by id and keeps fields it doesn't know", () => {
    const stored = readSharedTags(MAP);
    expect(stored.patchable).toBe(true);
    expect(stored.entries.other).toEqual({ label: 'Other', color: 'chartreuse', icon: 'flame' });
    expect(stored.extra).toEqual({ note: 'kept' });
  });

  it('reads the earlier list and bare-array shapes, for converting', () => {
    const fromList = readSharedTags({ list: [{ id: 'urgent', label: 'Urgent', color: 'red' }, { id: 'URGENT', label: 'Twice' }] });
    expect(fromList).toEqual({ entries: { urgent: { label: 'Urgent', color: 'red' } }, extra: {}, patchable: false });
    expect(readSharedTags([{ id: 'later', label: 'Later', color: 'blue' }]).entries).toEqual({ later: { label: 'Later', color: 'blue' } });
  });

  it('drops what cannot be a tag', () => {
    const stored = readSharedTags({ tags: { 'has space': { label: 'x' }, 'ctl\u0001': { label: 'x' }, fine: 'not an object', ok: {} } });
    expect(Object.keys(stored.entries)).toEqual(['ok']);
    expect(readSharedTags(undefined)).toEqual(EMPTY_SHARED_TAGS);
  });
});

describe('parseSharedTags', () => {
  it('reads the map by tag id, sorted by name, with the sidebar visibility and without unknown fields', () => {
    expect(parseSharedTags({
      tags: {
        urgent: { label: 'Urgent', color: 'red-dark', visibility: 'show', by: 'x' },
        billing: { label: '  Billing  ', color: 'teal' },
        unnamed: { color: 'blue' },
      },
      version: 2,
    })).toEqual([
      { id: 'billing', label: 'Billing', color: 'teal' },
      { id: 'unnamed', label: 'unnamed', color: 'blue' },
      { id: 'urgent', label: 'Urgent', color: 'red', visibility: 'show' },
    ]);
  });

  it('reads the earlier list and bare-array shapes, once per id', () => {
    const list = [{ id: 'a', label: 'A', color: 'green' }, { id: 'A', label: 'dup' }, { label: 'no id' }];
    expect(parseSharedTags({ list })).toEqual([{ id: 'a', label: 'A', color: 'green' }]);
    expect(parseSharedTags(list)).toEqual([{ id: 'a', label: 'A', color: 'green' }]);
  });

  it('drops ids no keyword can hold and caps long group names at 30', () => {
    const tags = parseSharedTags({
      tags: { 'has space': { label: 'x' }, 'a*b': { label: 'y' }, ok: { label: 'z'.repeat(50) } },
    });
    expect(tags.map((t) => t.id)).toEqual(['ok']);
    expect(tags[0].label).toHaveLength(30);
  });

  it('keeps own tag names up to 255 characters', () => {
    const stored = readSharedTags({ tags: { ok: { label: 'z'.repeat(300), color: 'blue' } } });
    expect(ownDefinitions(stored)[0].label).toHaveLength(255);
    expect(sharedDefinitions(stored)[0].label).toHaveLength(30);
  });

  it('reads nothing from junk', () => {
    expect(parseSharedTags(undefined)).toEqual([]);
    expect(parseSharedTags('tags')).toEqual([]);
    expect(parseSharedTags({ tags: [1, 2] })).toEqual([]);
  });
});

describe('keywordColorFromPalette', () => {
  it.each([
    ['#ff0000', 'red'], ['#DC143C', 'red'], ['#8b4513', 'orange'], ['#ffd700', 'yellow'], ['#9acd32', 'lime'], ['#228b22', 'green'],
    ['#008080', 'teal'], ['#1e3a8a', 'blue'], ['#4b0082', 'purple'], ['#ffc0cb', 'pink'], ['#ff69b4', 'pink'],
    ['#000000', 'gray'], ['#ffffff', 'gray'], ['#a1b2c3', 'gray'], ['#12345', 'gray'], ['#1234567', 'gray'],
  ])('shows the free colour %s as %s', (hex, name) => {
    expect(keywordColorFromPalette(hex)).toBe(name);
  });

  it("maps the webmail's shades onto the app's colours and unknown ones to grey", () => {
    expect(keywordColorFromPalette('blue-light')).toBe('blue');
    expect(keywordColorFromPalette('blue-dark')).toBe('blue');
    expect(keywordColorFromPalette('amber')).toBe('amber');
    expect(keywordColorFromPalette('magenta')).toBe('gray');
    expect(keywordColorFromPalette(7)).toBe('gray');
  });
});

describe('mergeSharedTags', () => {
  it('lets the shared definition name a tag and keeps the own ones nobody shared', () => {
    const shared = [{ id: 'Red', label: 'Escalated', color: 'red' as const }];
    const personal = [
      { id: 'red', label: 'Red', color: 'red' as const },
      { id: 'blue', label: 'Blue', color: 'blue' as const },
    ];
    expect(mergeSharedTags(shared, personal)).toEqual([
      { id: 'Red', label: 'Escalated', color: 'red' },
      { id: 'blue', label: 'Blue', color: 'blue' },
    ]);
    expect(mergeSharedTags([], personal)).toBe(personal);
  });
});

describe('planSharedTagsSave', () => {
  it('patches only the tags that change', () => {
    const { patches, result } = planSharedTagsSave(readSharedTags(MAP), [
      { id: 'new/child', value: { label: 'Child', color: 'blue' } },
      { id: 'URGENT', value: null },
    ]);
    expect(patches).toEqual([
      { path: ['tags', 'new/child'], value: { label: 'Child', color: 'blue' } },
      { path: ['tags', 'urgent'], value: null },
    ]);
    expect(Object.keys(result.entries).sort()).toEqual(['new/child', 'other']);
  });

  it("keeps the fields of a changed tag it doesn't know, and its color unless one was picked", () => {
    const { patches } = planSharedTagsSave(readSharedTags(MAP), [{ id: 'other', value: { label: 'Renamed' } }]);
    expect(patches).toEqual([{ path: ['tags', 'other'], value: { label: 'Renamed', color: 'chartreuse', icon: 'flame' } }]);
  });

  it('keeps webmail shades, hex colors, visibility: unread, and addedBy through an edit on the phone', () => {
    const stored = readSharedTags({
      tags: {
        work: { label: 'Work', color: '#a1b2c3', visibility: 'unread', addedBy: 'crm', position: 1000 },
        shade: { label: 'Shade', color: 'blue-dark', position: 2000 },
      },
      deleted: {},
    });
    const shown = ownDefinitions(stored);
    expect(shown).toEqual([
      { id: 'work', label: 'Work', color: 'gray', visibility: 'unread' },
      { id: 'shade', label: 'Shade', color: 'blue' },
    ]);
    const renamed = shown.map((tag) => (tag.id === 'work' ? { ...tag, label: 'Office' } : tag.id === 'shade' ? { ...tag, label: 'Navy' } : tag));
    const changes = ownTagChanges(stored, renamed, 100);
    const { patches, result } = planSharedTagsSave(stored, changes);
    expect(patches).toEqual([
      { path: ['tags', 'work', 'label'], value: 'Office' },
      { path: ['tags', 'shade', 'label'], value: 'Navy' },
    ]);
    expect(result.entries.work).toEqual({ label: 'Office', color: '#a1b2c3', visibility: 'unread', addedBy: 'crm', position: 1000 });
    expect(result.entries.shade).toEqual({ label: 'Navy', color: 'blue-dark', position: 2000 });
  });

  it('writes an earlier shape once, whole, as the map', () => {
    const { patches, result } = planSharedTagsSave(
      readSharedTags({ list: [{ id: 'urgent', label: 'Urgent', color: 'red' }] }),
      [{ id: 'later', value: { label: 'Later', color: 'blue' } }],
    );
    expect(patches).toEqual([{ path: [], value: { tags: { urgent: { label: 'Urgent', color: 'red' }, later: { label: 'Later', color: 'blue' } } } }]);
    expect(result.patchable).toBe(true);
  });

  it('refuses more than 8 KB of UTF-8, counted in bytes not characters', () => {
    const changes: SharedTagChange[] = Array.from({ length: 100 }, (_, i) => ({ id: `t${i}`, value: { label: 'ä'.repeat(30), color: 'red' } }));
    const json = JSON.stringify({ tags: Object.fromEntries(changes.map((c) => [c.id, c.value])) });
    expect(json.length).toBeLessThan(8192);
    expect(() => planSharedTagsSave(EMPTY_SHARED_TAGS, changes)).toThrow(MetadataTooLargeError);
    expect(() => planSharedTagsSave(EMPTY_SHARED_TAGS, changes.slice(0, 50))).not.toThrow();
  });
});

describe("the order of a login's own tags", () => {
  const at = { a: 1000, b: 2000, c: 3000, d: 4000 };

  it.each([
    ['one moved down', ['b', 'c', 'a', 'd'], { a: 3500 }],
    ['one moved to the top', ['d', 'a', 'b', 'c'], { d: 0 }],
    ['one moved to the end', ['a', 'c', 'd', 'b'], { b: 5000 }],
    ['a new one', ['a', 'x', 'b', 'c', 'd'], { x: 1500 }],
    ['the same order', ['a', 'b', 'c', 'd'], {}],
  ])('changes the position of as few as possible: %s', (_name, order, changed) => {
    expect(positionsFor(order, at)).toEqual(changed);
  });

  it('gives everything a new place when there is no room between two', () => {
    expect(positionsFor(['a', 'x', 'b'], { a: 1, b: 2 })).toEqual({ a: 1000, x: 2000, b: 3000 });
  });

  it('puts tags without a position last, by name, and a tag moved behind them where it was dropped', () => {
    const stored = readSharedTags({ tags: { b: { label: 'B', color: 'red' }, a: { label: 'A', color: 'red' }, z: { label: 'Z', color: 'red', position: 5 } } });
    const [z, a, b] = ownDefinitions(stored);
    expect([z.id, a.id, b.id]).toEqual(['z', 'a', 'b']);
    const after = applySharedTagChanges(stored, ownTagChanges(stored, [a, z, b], 1));
    expect(ownDefinitions(after).map((tag) => tag.id)).toEqual(['a', 'z', 'b']);
  });

  it('is what the list was, for any list it is changed to', () => {
    let stored = readSharedTags({ tags: {} });
    let seed = 7;
    const random = (below: number) => { seed = (seed * 16807) % 2147483647; return seed % below; };
    for (let round = 0; round < 200; round++) {
      const list = ownDefinitions(stored);
      for (let i = 0; i < 3; i++) {
        if (random(3) === 0 || list.length < 3) list.splice(random(list.length + 1), 0, { id: `t${round}-${i}`, label: `Tag ${random(50)}`, color: 'red' });
        else if (random(4) === 0) list.splice(random(list.length), 1);
        else list.splice(random(list.length), 0, ...list.splice(random(list.length), 1));
      }
      stored = applySharedTagChanges(stored, ownTagChanges(stored, list, round));
      expect(ownDefinitions(stored)).toEqual(list);
    }
  });
});

describe('notes about deleted tags', () => {
  it('make room for the tags, the oldest first', () => {
    const deleted = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`gone-${i}`, 1_767_000_000 + i]));
    const stored = readSharedTags({ tags: {}, deleted });
    const changes: SharedTagChange[] = Array.from({ length: 50 }, (_, i) => ({ id: `t${i}`, value: { label: `Tag ${i}`, color: 'red' } }));
    const { result } = planSharedTagsSave(stored, changes);
    expect(Object.keys(result.entries)).toHaveLength(50);
    expect(result.extra.deleted).toHaveProperty('gone-299');
    expect(result.extra.deleted).not.toHaveProperty('gone-0');
  });
});

describe('whether a waiting change still holds', () => {
  const add: SharedTagChange = { id: 'x', value: { label: 'X' }, at: 100 };
  const readd: SharedTagChange = { ...add, at: 61 };
  const tag = (made?: number) => ({ tags: { x: { label: 'X', ...(made ? { made } : {}) } }, deleted: {} });
  const note = (at: number) => ({ tags: {}, deleted: { x: at } });
  const nothing = { tags: {}, deleted: {} };
  const tried = ['r1'];

  it.each([
    ['make, never sent: no tag', nothing, add, true],
    ['make, never sent: somebody made one', tag(90), add, false],
    ['make, never sent: one was deleted that nobody here had seen, by a clock that is behind', note(50), add, true],
    ['make, never sent: the same, by a clock that is ahead', note(500), add, true],
    ["make, tried: it didn't arrive", nothing, { ...add, tried }, true],
    ['make, tried: it did', tag(100), { ...add, tried }, false],
    ['make, tried: it did, and was deleted since, by any clock', note(101), { ...add, tried }, false],
    ["make again, tried: it didn't arrive, the note the person saw is still there", note(60), { ...readd, tried }, true],
    ['make, tried: another one was deleted before this one was made', note(70), { ...add, tried }, true],
    ['from a list: no tag', nothing, { id: 'x', value: {} }, true],
    ['from a list: deleted, however long ago', note(1), { id: 'x', value: {} }, false],
    ['delete: that tag', tag(), { id: 'x', value: null, at: 100 }, true],
    ['delete: that tag, made again before', tag(61), { id: 'x', value: null, at: 100, of: 61 }, true],
    ['delete: made again since, by a clock that is behind', tag(30), { id: 'x', value: null, at: 100 }, false],
    ['delete: made again since, by a clock that is ahead', tag(500), { id: 'x', value: null, at: 100, of: 61 }, false],
    ['delete: gone, with a note', note(30), { id: 'x', value: null, at: 100 }, false],
    ['delete: gone without a note', nothing, { id: 'x', value: null, at: 100 }, true],
    ['edit', tag(500), { id: 'x', value: { label: 'Y' }, edit: true as const, at: 100 }, true],
  ] as Array<[string, unknown, SharedTagChange, boolean]>)('%s', (_name, account, change, holds) => {
    const { left, gone } = settleChanges(readSharedTags(account), [change]);
    expect([left.length, gone.length]).toEqual(holds ? [1, 0] : [0, 1]);
  });

  const of = (changes: SharedTagChange[]) => changes.map(({ at, of: tagOf }) => [at, tagOf]);

  it('a tag that goes over a higher note gets a number above it, and what waits behind it follows', () => {
    const queue: SharedTagChange[] = [add, { id: 'x', value: null, at: 101, of: 100 }, { ...add, at: 102 }, { id: 'x', value: null, at: 900, of: 102 }];
    const { left } = settleChanges(readSharedTags(note(500)), queue);
    expect(of(left)).toEqual([[501, undefined], [502, 501], [503, undefined], [900, 503]]);
    const sent = markTried([left[0]], 'r1');
    expect(settleChanges(readSharedTags(note(500)), sent).left).toEqual(sent);
    expect(settleChanges(readSharedTags(note(502)), sent).left).toEqual([]);
  });

  it('a request that was refused says nothing about another one with the same change', () => {
    const both = markTried(markTried([{ ...add, key: 'k1' }], 'r1'), 'r2');
    expect(both[0].tried).toEqual(['r1', 'r2']);
    const left = unmarkTried(both, new Set(['r1']));
    expect(settleChanges(readSharedTags(note(200)), left).left).toEqual([]);
    expect(unmarkTried(left, new Set(['r2']))).toEqual([{ ...add, key: 'k1' }]);
    expect(['r3', 'r4', 'r5', 'r6'].reduce(markTried, left)[0].tried).toHaveLength(3);
  });

  it('a tag made without a connection leaves the numbers of the ones before it behind', () => {
    const early = markTried([{ ...add, at: 500 }], 'r1');
    let account = readSharedTags(note(501));
    account = applySharedTagChanges(account, settleChanges(account, [add]).left);
    expect(settleChanges(account, [{ id: 'x', value: null, at: 101, of: 100 }]).left).toEqual([]);
    account = applySharedTagChanges(account, ownTagChanges(account, [], 101));
    expect(settleChanges(account, early).left).toEqual([]);
  });

  function changesTo(stored: StoredSharedTags, steps: Array<'delete' | 'make'>, now: number): SharedTagChange[] {
    let seen = stored;
    return steps.flatMap((step) => {
      const list = ownDefinitions(seen).filter((known) => known.id !== 'x');
      const changes = ownTagChanges(seen, step === 'make' ? [...list, { id: 'x', label: 'X', color: 'red' }] : list, now);
      seen = applySharedTagChanges(seen, changes);
      return changes;
    });
  }

  const waysOn = (stored: StoredSharedTags, most: number) => Array.from({ length: most + 1 }, (_, count) =>
    Array.from({ length: count }, (_step, i) => ((i % 2 === 0) === ('x' in stored.entries) ? 'delete' as const : 'make' as const)));

  it.each([[0], [300], [-300]])("one device's steps never undo what another did before and after them, its clock %i seconds off", (off) => {
    const starts = [tag(), nothing, note(1000), note(5000), tag(5000)].map(readSharedTags);
    for (const start of starts) {
      for (const steps of waysOn(start, 3)) {
        const waiting = changesTo(start, steps, 1000 + off);
        for (const before of waysOn(start, 2)) {
          const met = applySharedTagChanges(start, changesTo(start, before, 1000));
          const sent = markTried(settleChanges(met, waiting).left, 'r1');
          const arrived = applySharedTagChanges(met, sent);
          for (const later of waysOn(arrived, 3)) {
            const now = applySharedTagChanges(arrived, changesTo(arrived, later, 1005));
            expect(applySharedTagChanges(now, settleChanges(now, sent).left)).toEqual(now);
          }
          expect(applySharedTagChanges(met, settleChanges(met, sent).left)).toEqual(arrived);
        }
      }
    }
  });
});

describe('rebaseChanges and listWithChanges', () => {
  it('turns an edit of a tag absent on the server into making it, without bringing back a deleted one or a bare reorder', () => {
    const from = storedFromList([
      { id: 'a', label: 'A', color: 'red' },
      { id: 'b', label: 'B', color: 'blue' },
      { id: 'c', label: 'C', color: 'green' },
    ]);
    const to = readSharedTags({ tags: {}, deleted: { b: 10 } });
    const changes: SharedTagChange[] = [
      { id: 'a', value: { label: 'A2' }, edit: true, at: 20 },
      { id: 'b', value: { label: 'B2' }, edit: true, at: 20 },
      { id: 'c', value: { position: 500 }, edit: true, at: 20 },
    ];
    expect(rebaseChanges(changes, from, to)).toEqual([
      { id: 'a', value: { label: 'A2', color: 'red', position: 1000 }, at: 20 },
      { id: 'b', value: { label: 'B2' }, edit: true, at: 20 },
    ]);
  });

  it('applies waiting deletes, edits, order and new tags to a device list while keeping untouched objects and unsafe ids', () => {
    const untouched = { id: 'keep', label: 'Keep', color: 'blue' as const };
    const unsafe = { id: 'has space', label: 'Old', color: 'red' as const };
    const list = [
      { id: 'drop', label: 'Drop', color: 'red' as const },
      untouched,
      { id: 'edit', label: 'Edit', color: 'green' as const },
      unsafe,
    ];
    const stored = storedFromList(list);
    const changes = ownTagChanges(stored, [
      { id: 'edit', label: 'Edited', color: 'green' },
      untouched,
      { id: 'added', label: 'Added', color: 'teal' },
    ], 100);
    const next = listWithChanges(list, changes);
    expect(next.map((t) => [t.id, t.label])).toEqual([
      ['edit', 'Edited'],
      ['keep', 'Keep'],
      ['added', 'Added'],
      ['has space', 'Old'],
    ]);
    expect(next[1]).toBe(untouched);
  });
});

describe('a tag deleted and made again in another spelling', () => {
  it('is deleted under the one and written under the other, in one save', () => {
    const stored = readSharedTags({ tags: { Work: { label: 'Old', color: 'red' } } });
    const { patches, result } = planSharedTagsSave(stored, [{ id: 'Work', value: null }, { id: 'work', value: { label: 'Work', color: 'red' } }]);
    expect(patches).toEqual([{ path: ['tags', 'Work'], value: null }, { path: ['tags', 'work'], value: { label: 'Work', color: 'red' } }]);
    expect(Object.keys(result.entries)).toEqual(['work']);
  });
});

describe('picked colour overrides and raw restore', () => {
  it('writes an explicitly picked base colour over a webmail shade or custom hex colour', () => {
    const stored = readSharedTags({
      tags: {
        shade: { label: 'Shade', color: 'blue-dark', position: 1000 },
        hex: { label: 'Hex', color: '#a1b2c3', addedBy: 'crm', position: 2000 },
      },
    });
    const list = ownDefinitions(stored);
    // Without pickedColors, display-equivalent colours produce no changes.
    expect(ownTagChanges(stored, list, 100)).toEqual([]);

    // Explicitly picking `blue` on `blue-dark` and `gray` on `#a1b2c3` writes both colours.
    const changes = ownTagChanges(stored, list, 100, { pickedColors: new Set(['shade', 'hex']) });
    expect(changes).toEqual([
      { id: 'shade', value: { color: 'blue' }, edit: true, at: 100 },
      { id: 'hex', value: { color: 'gray' }, edit: true, at: 100 },
    ]);
    const { result } = planSharedTagsSave(stored, changes);
    expect(result.entries.shade).toMatchObject({ label: 'Shade', color: 'blue', position: 1000 });
    expect(result.entries.hex).toMatchObject({ label: 'Hex', color: 'gray', addedBy: 'crm', position: 2000 });
  });

  it('restores a deleted raw tag entry over its deletion note with all fields and position intact', () => {
    const raw = { label: 'VIP', color: '#a1b2c3', visibility: 'unread', addedBy: 'crm', customField: 42, position: 2000, made: 50 };
    const stored = readSharedTags({
      tags: {
        a: { label: 'A', color: 'red', position: 1000 },
        c: { label: 'C', color: 'green', position: 3000 },
      },
      deleted: { vip: 120 },
    });
    const changes = restoreTagChanges(stored, 'vip', raw, 1, 100);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      id: 'vip',
      at: 121,
      value: { label: 'VIP', color: '#a1b2c3', visibility: 'unread', addedBy: 'crm', customField: 42, position: 2000 },
    });
    const { result } = planSharedTagsSave(stored, changes);
    expect(result.entries.vip).toEqual({
      label: 'VIP',
      color: '#a1b2c3',
      visibility: 'unread',
      addedBy: 'crm',
      customField: 42,
      position: 2000,
      made: 121,
    });
    expect(ownDefinitions(result).map((t) => t.id)).toEqual(['a', 'vip', 'c']);
  });
});
