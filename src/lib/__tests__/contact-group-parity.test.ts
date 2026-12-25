import { describe, expect, it } from 'vitest';
import type { ContactCard } from '../../api/types';
import { getDateParts } from '../contact-utils';
import { cleanGroupMembers } from '../contact-related';
import {
  selectAddressOnlyGroupMembers,
  selectGroupMembers,
  selectGroupsForContact,
} from '../../stores/contacts-store';

const card = (id: string, extra: Partial<ContactCard> = {}): ContactCard => ({
  id,
  addressBookIds: { ab1: true },
  ...extra,
});

describe('contacts group and date parity', () => {
  it('resolves prefixed member ids, address-only members, and reverse group membership', () => {
    const alice = card('acc1:c1', {
      originalId: 'c1',
      accountId: 'acc1',
      isShared: true,
      uid: 'urn:uuid:1111',
      emails: { e1: { address: 'alice@example.org' } },
    });
    const group = card('g1', {
      kind: 'group',
      accountId: 'acc1',
      isShared: true,
      members: {
        'acc2:c1': true,
        'mailto:guest@example.org': true,
        'alice@example.org': true,
      },
    });
    const contacts = [alice, group];
    expect(selectGroupMembers({ contacts }, 'g1').map((c) => c.id)).toEqual(['acc1:c1']);
    expect(selectAddressOnlyGroupMembers({ contacts }, 'g1')).toEqual(['guest@example.org', 'alice@example.org']);
    expect(selectGroupsForContact({ contacts }, alice).map((g) => g.id)).toEqual(['g1']);
  });

  it('reads a member id in the account of the group', () => {
    const own = card('c1', { emails: { e: { address: 'own@example.org' } } });
    const shared = card('acc1:c1', { originalId: 'c1', accountId: 'acc1', isShared: true });
    const ownGroup = card('g1', { kind: 'group', members: { c1: true } });
    const sharedGroup = card('acc1:g1', { originalId: 'g1', accountId: 'acc1', isShared: true, kind: 'group', members: { c1: true } });
    const contacts = [own, shared, ownGroup, sharedGroup];
    expect(selectGroupMembers({ contacts }, 'g1')).toEqual([own]);
    expect(selectGroupMembers({ contacts }, 'acc1:g1')).toEqual([shared]);
    expect(selectGroupsForContact({ contacts }, own)).toEqual([ownGroup]);
    expect(selectGroupsForContact({ contacts }, shared)).toEqual([sharedGroup]);
  });

  it('finds a member of another account by its uid, or by an id that spells out the account', () => {
    const own = card('c1');
    const shared = card('acc1:c1', { originalId: 'c1', accountId: 'acc1', isShared: true });
    const other = card('acc1:c2', { originalId: 'c2', accountId: 'acc1', isShared: true, uid: 'urn:uuid:2222' });
    const group = card('g1', { kind: 'group', members: { 'acc1:c1': true, 'urn:uuid:2222': true } });
    expect(selectGroupMembers({ contacts: [own, shared, other, group] }, 'g1')).toEqual([shared, other]);
    const copy = card('c2', { uid: 'urn:uuid:2222' });
    expect(selectGroupMembers({ contacts: [own, shared, other, copy, group] }, 'g1')).toEqual([shared, copy]);
  });

  it('keeps what names a copy that is left when a contact is deleted', () => {
    const own = card('c1', { uid: 'urn:uuid:1111' });
    const shared = card('acc1:c1', { originalId: 'c1', accountId: 'acc1', isShared: true, uid: 'urn:uuid:1111' });
    const bob = card('c2', { relatedTo: { 'urn:uuid:1111': { relation: { spouse: true } } } });
    const group = card('g1', { kind: 'group', members: { 'urn:uuid:1111': true, c1: true } });
    const contacts = [own, shared, bob, group];
    expect(cleanGroupMembers(contacts, new Set(['acc1:c1']))).toEqual(contacts);
    const [, , , emptied] = cleanGroupMembers(contacts, new Set(['c1', 'acc1:c1']));
    expect(emptied.members).toEqual({});
  });

  it('scrubs relatedTo references when a contact is deleted', () => {
    const alice = card('c1', { uid: 'uid-alice' });
    const bob = card('c2', { relatedTo: { 'urn:uuid:uid-alice': { relation: { spouse: true } }, other: {} } });
    const cleaned = cleanGroupMembers([alice, bob], new Set(['c1']));
    expect(Object.keys(cleaned[1].relatedTo ?? {})).toEqual(['other']);
  });

  it('keeps ISO date strings on their UTC calendar day west of UTC', () => {
    expect(getDateParts('1990-03-15' as never)).toEqual({ year: 1990, month: 3, day: 15 });
    expect(getDateParts('1990-03-15T00:00:00Z' as never)).toEqual({ year: 1990, month: 3, day: 15 });
  });
});
