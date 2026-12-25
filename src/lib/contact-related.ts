import type { AddressBook, ContactCard } from '../api/types';
import { isContactReadOnly } from './contact-read-only';

/** A card's uid as other cards name it: with or without `urn:uuid:`, in any case. */
function bareUid(value: string): string {
  return value.trim().replace(/^urn:uuid:/i, '').toLowerCase();
}

/**
 * The card a `relatedTo` key names. RFC 9553 keys the map by the related
 * card's uid, so the card is looked up among the loaded ones: in the same
 * account as `contact` first, since a uid is only unique within an account.
 * Ported from the webmail's lib/contact-related.ts (83c6e5eef, #1578).
 *
 * Undefined when no card has that uid. Importers also keep other values
 * there (a name from an Android custom relation, a URL); those are shown as
 * stored.
 */
export function findRelatedContact(
  key: string,
  contact: Pick<ContactCard, 'id' | 'accountId'>,
  contacts: readonly ContactCard[],
): ContactCard | undefined {
  const wanted = bareUid(key);
  if (!wanted) return undefined;
  const matches = contacts.filter((c) => c.id !== contact.id && !!c.uid && bareUid(c.uid) === wanted);
  if (matches.length === 0) return undefined;
  return matches.find((c) => sameAccount(c, contact)) ?? (matches.length === 1 ? matches[0] : undefined);
}

/** Whether two cards live in one account. A card of the own account carries no `accountId`. */
function sameAccount(a: Pick<ContactCard, 'accountId'>, b: Pick<ContactCard, 'accountId'>): boolean {
  return (a.accountId ?? '') === (b.accountId ?? '');
}

function bareContactKey(key: string): string {
  const withoutUrn = key.replace(/^urn:uuid:/i, '');
  const colonIdx = withoutUrn.indexOf(':');
  return colonIdx > 0 && !withoutUrn.includes('@') ? withoutUrn.slice(colonIdx + 1) : withoutUrn;
}

function memberKeyMatchesUid(key: string, contact: ContactCard): boolean {
  if (!contact.uid) return false;
  const bare = bareContactKey(key);
  return key === contact.uid || bare === contact.uid || bare === contact.uid.replace(/^urn:uuid:/i, '');
}

/**
 * Whether a group's member key could name this card, by its id (also a shared
 * card's own) or uid. Ids repeat across accounts: `cardsForMemberKey` says
 * which card a group means.
 */
export function memberKeyMatchesContact(key: string, contact: ContactCard): boolean {
  const bare = bareContactKey(key);
  if (key === contact.id || bare === contact.id || bare === bareContactKey(contact.id)) return true;
  if (contact.originalId && (key === contact.originalId || bare === contact.originalId)) return true;
  return memberKeyMatchesUid(key, contact);
}

/**
 * The cards a key in `group.members` names: those of the group's own account.
 * A card of another account counts only when the key is its uid and the
 * group's account has no such card, or when the key spells out that account
 * (`<accountId>:<id>`).
 */
export function cardsForMemberKey(
  key: string,
  group: Pick<ContactCard, 'accountId'>,
  contacts: readonly ContactCard[],
): ContactCard[] {
  const matches = contacts.filter((c) => memberKeyMatchesContact(key, c));
  const spelledOut = matches.filter((c) => c.isShared && c.id === key);
  if (spelledOut.length > 0) return spelledOut;
  const own = matches.filter((c) => sameAccount(c, group));
  return own.length > 0 ? own : matches.filter((c) => memberKeyMatchesUid(key, c));
}

/**
 * The key a group lists a card under: its uid (RFC 9553 §2.1.6), or the id
 * for legacy cards that never got one (#644), with the account when that is
 * not the group's.
 */
export function memberKeyFor(contact: ContactCard, group: Pick<ContactCard, 'accountId'> | undefined): string {
  if (contact.uid) return contact.uid;
  return group && sameAccount(contact, group) ? contact.originalId || contact.id : contact.id;
}

/**
 * The list after `removedIds` are deleted, with nothing left that names one of
 * them: group members, and `relatedTo` entries of cards that can be written.
 * An entry stays while it still leads to a card, such as a copy in another
 * account. The deleted cards themselves are still in the result.
 */
export function cleanGroupMembers(
  contacts: ContactCard[],
  removedIds: ReadonlySet<string>,
  addressBooks: readonly AddressBook[] = [],
): ContactCard[] {
  const removed = contacts.filter((c) => removedIds.has(c.id));
  if (removed.length === 0) return contacts;
  const remaining = contacts.filter((c) => !removedIds.has(c.id));
  const remainingUids = new Set(remaining.filter((c) => c.uid).map((c) => bareUid(c.uid!)));
  const goneUids = new Set(removed.filter((c) => c.uid).map((c) => bareUid(c.uid!)).filter((uid) => !!uid && !remainingUids.has(uid)));

  const staleMember = (key: string, group: ContactCard) =>
    removed.some((c) => memberKeyMatchesContact(key, c))
    && cardsForMemberKey(key, group, contacts).some((c) => removedIds.has(c.id))
    && cardsForMemberKey(key, group, remaining).length === 0;
  const without = <T>(map: Record<string, T>, stale: (key: string) => boolean): Record<string, T> | null => {
    const kept = Object.entries(map).filter(([key]) => !stale(key));
    return kept.length === Object.keys(map).length ? null : Object.fromEntries(kept);
  };

  return contacts.map((c) => {
    const members = c.kind === 'group' && c.members ? without(c.members, (key) => staleMember(key, c)) : null;
    const relatedTo = c.relatedTo && !isContactReadOnly(c, [...addressBooks])
      ? without(c.relatedTo, (key) => goneUids.has(bareUid(key)))
      : null;
    if (!members && !relatedTo) return c;
    return {
      ...c,
      ...(members ? { members } : {}),
      ...(relatedTo ? { relatedTo: Object.keys(relatedTo).length > 0 ? relatedTo : undefined } : {}),
    };
  });
}
