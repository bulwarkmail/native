import { describe, expect, it } from 'vitest';
import type { ContactCard } from '../../api/types';
import { getDateParts } from '../contact-utils';
import {
  cleanGroupMembers,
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
      uid: 'urn:uuid:1111',
      emails: { e1: { address: 'alice@example.org' } },
    });
    const group = card('g1', {
      kind: 'group',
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
