import { describe, it, expect, vi, beforeEach } from 'vitest';

const session = {
  capabilities: { 'urn:ietf:params:jmap:contacts': {} } as Record<string, unknown>,
  primaryAccounts: {} as Record<string, string>,
  accounts: {} as Record<string, { name: string; isPersonal: boolean; accountCapabilities?: Record<string, unknown> }>,
};

vi.mock('../jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    username: 'me@example.com',
    get currentSession() { return session; },
    request: vi.fn(),
    getMaxObjectsInGet: () => 500,
    getMaxObjectsInSet: () => 3,
  },
}));

import { jmapClient } from '../jmap-client';
import { JMAPSetError } from '../jmap-result';
import {
  getContactMedia,
  getAddressBooks,
  getAllAddressBooks,
  getContactsAccountId,
  getContactCapableAccountIds,
  queryContacts,
  getContacts,
  getAllContacts,
  createContact,
  updateContact,
  deleteContacts,
  createAddressBook,
  updateAddressBook,
  setDefaultAddressBook,
  deleteAddressBook,
  setAddressBookShare,
} from '../contacts';

const mockRequest = jmapClient.request as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  session.primaryAccounts = {};
  session.accounts = {};
});

describe('contacts operations', () => {
  describe('account resolution', () => {
    it('prefers the contacts primary account over the mail account', () => {
      expect(getContactsAccountId()).toBe('acc-1');
      session.primaryAccounts = { 'urn:ietf:params:jmap:contacts': 'acc-contacts' };
      expect(getContactsAccountId()).toBe('acc-contacts');
    });

    it('lists contacts-capable and non-personal accounts after the primary', () => {
      session.accounts = {
        'acc-1': { name: 'me', isPersonal: true },
        'acc-team': { name: 'Team', isPersonal: false },
        'acc-cal': { name: 'Cal', isPersonal: true, accountCapabilities: { 'urn:ietf:params:jmap:calendars': {} } },
        'acc-ct': { name: 'Ct', isPersonal: true, accountCapabilities: { 'urn:ietf:params:jmap:contacts': {} } },
      };
      expect(getContactCapableAccountIds()).toEqual(['acc-1', 'acc-team', 'acc-ct']);
    });

    it('leaves out a shared account that lists its capabilities without contacts (bulwarkmail/webmail#1239)', () => {
      session.accounts = {
        'acc-1': { name: 'me', isPersonal: true },
        'acc-mail': { name: 'Mail only', isPersonal: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } },
        'acc-team': { name: 'Team', isPersonal: false, accountCapabilities: { 'urn:ietf:params:jmap:contacts': {} } },
      };
      expect(getContactCapableAccountIds()).toEqual(['acc-1', 'acc-team']);
    });
  });

  describe('setAddressBookShare', () => {
    const read = { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false };

    it('patches one principal on the book', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['AddressBook/set', { updated: { ab: null } }, '0']] });
      await setAddressBookShare('ab', 'carol', read, 'acc-team');
      expect(mockRequest.mock.calls[0][0]).toEqual([['AddressBook/set', {
        accountId: 'acc-team',
        update: { ab: { 'shareWith/carol': read } },
      }, '0']]);
      await setAddressBookShare('ab', 'carol', null);
      expect(mockRequest.mock.calls[1][0][0][1]).toEqual({ accountId: 'acc-1', update: { ab: { 'shareWith/carol': null } } });
    });

    it('throws when the server refuses or does not confirm', async () => {
      mockRequest.mockResolvedValueOnce({
        methodResponses: [['AddressBook/set', { notUpdated: { ab: { type: 'forbidden', description: 'no' } } }, '0']],
      });
      await expect(setAddressBookShare('ab', 'carol', read)).rejects.toThrow('no');
      mockRequest.mockResolvedValueOnce({ methodResponses: [['AddressBook/set', { updated: {} }, '0']] });
      await expect(setAddressBookShare('ab', 'carol', read)).rejects.toThrow('Server did not confirm the share update');
    });
  });

  describe('getAddressBooks', () => {
    it('should fetch address books with an explicit property list', async () => {
      const books = [{ id: 'ab-1', name: 'Personal' }];
      mockRequest.mockResolvedValue({
        methodResponses: [['AddressBook/get', { list: books }, '0']],
      });

      const result = await getAddressBooks();
      expect(result).toEqual(books);
      const call = mockRequest.mock.calls[0][0][0];
      expect(call[0]).toBe('AddressBook/get');
      expect(call[1].accountId).toBe('acc-1');
      expect(call[1].properties).toEqual(expect.arrayContaining(['shareWith', 'myRights', 'isDefault']));
      expect(mockRequest.mock.calls[0][1]).toEqual(expect.arrayContaining(['urn:ietf:params:jmap:contacts']));
    });

    it('throws on a method-level error', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['error', { type: 'serverFail', description: 'boom' }, '0']],
      });
      await expect(getAddressBooks()).rejects.toThrow('boom');
    });
  });

  describe('getAllAddressBooks', () => {
    it('namespaces books from shared accounts and tags them', async () => {
      session.accounts = {
        'acc-1': { name: 'me', isPersonal: true },
        'acc-team': { name: 'Team', isPersonal: false },
      };
      mockRequest
        .mockResolvedValueOnce({ methodResponses: [['AddressBook/get', { list: [{ id: 'default', name: 'Mine' }] }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['AddressBook/get', { list: [{ id: 'default', name: 'Shared' }] }, '0']] });

      const books = await getAllAddressBooks();
      expect(books).toHaveLength(2);
      expect(books[0]).toMatchObject({ id: 'default', originalId: 'default', isShared: false });
      expect(books[1]).toMatchObject({
        id: 'acc-team:default', originalId: 'default', accountId: 'acc-team', accountName: 'Team', isShared: true,
      });
    });

    it('keeps own books when a shared account fails', async () => {
      session.accounts = {
        'acc-1': { name: 'me', isPersonal: true },
        'acc-team': { name: 'Team', isPersonal: false },
      };
      mockRequest
        .mockResolvedValueOnce({ methodResponses: [['AddressBook/get', { list: [{ id: 'default', name: 'Mine' }] }, '0']] })
        .mockRejectedValueOnce(new Error('forbidden'));

      const books = await getAllAddressBooks();
      expect(books.map((b) => b.id)).toEqual(['default']);
    });
  });

  describe('queryContacts', () => {
    it('should query contacts with text filter', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/query', { ids: ['c1', 'c2'], total: 2 }, '0']],
      });

      const result = await queryContacts({ text: 'john' });
      expect(result).toEqual(['c1', 'c2']);
      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].filter).toEqual({ text: 'john' });
      expect(call[1].position).toBe(0);
    });

    it('should omit filter when none provided', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/query', { ids: [] }, '0']],
      });

      await queryContacts();
      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].filter).toBeUndefined();
    });

    it('walks position until every id is collected', async () => {
      mockRequest
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/query', { ids: ['a', 'b'], total: 5 }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/query', { ids: ['c', 'd'], total: 5 }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/query', { ids: ['e'], total: 5 }, '0']] });

      const result = await queryContacts(undefined, 2);
      expect(result).toEqual(['a', 'b', 'c', 'd', 'e']);
      expect(mockRequest).toHaveBeenCalledTimes(3);
      expect(mockRequest.mock.calls[1][0][0][1].position).toBe(2);
      expect(mockRequest.mock.calls[2][0][0][1].position).toBe(4);
    });

    it('goes on after a page shorter than asked for while the total says there is more', async () => {
      mockRequest
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/query', { ids: ['a', 'b'], total: 3 }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/query', { ids: ['c'], total: 3 }, '0']] });

      expect(await queryContacts()).toEqual(['a', 'b', 'c']);
      expect(mockRequest.mock.calls[0][0][0][1]).toMatchObject({ limit: 500, calculateTotal: true });
      expect(mockRequest.mock.calls[1][0][0][1].position).toBe(2);
    });

    it('stops when the server returns a short page without a total', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/query', { ids: ['a'] }, '0']],
      });
      const result = await queryContacts(undefined, 2);
      expect(result).toEqual(['a']);
      expect(mockRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe('getContacts', () => {
    it('should fetch contacts by id', async () => {
      const contacts = [{ id: 'c1', name: { components: [{ kind: 'given', value: 'John' }] } }];
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/get', { list: contacts }, '0']],
      });

      const result = await getContacts(['c1']);
      expect(result).toEqual(contacts);
    });

    it('reads the calendar and scheduling links into the form fields', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/get', { list: [{
          id: 'c1',
          calendars: { cal: { kind: 'calendar', uri: 'https://cal' } },
          schedulingAddresses: { s: { uri: 'mailto:s@x' } },
        }] }, '0']],
      });
      const [card] = await getContacts(['c1']);
      expect(card).toMatchObject({ calendarUri: 'https://cal', schedulingUri: 'mailto:s@x' });
    });
  });

  // Stalwart refuses the whole card over calendarUri ("Invalid property.").
  describe('calendar, scheduling and free/busy links', () => {
    it('creates them as RFC 9553 calendars and scheduling addresses', async () => {
      mockRequest
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/set', { created: { 'new-contact': { id: 'c-new' } } }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/get', { list: [] }, '0']] });
      await createContact({ name: { full: 'A' }, calendarUri: 'https://cal', freeBusyUri: 'https://fb', schedulingUri: 'mailto:a@x' }, 'ab-1');
      const create = mockRequest.mock.calls[0][0][0][1].create['new-contact'];
      expect(create).not.toHaveProperty('calendarUri');
      expect(create).not.toHaveProperty('freeBusyUri');
      expect(create).not.toHaveProperty('schedulingUri');
      expect(Object.keys(create.calendars)).toEqual(['cal', 'fb']);
      expect(create.schedulingAddresses.sched.uri).toBe('mailto:a@x');
    });

    it('clears them on an update', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['ContactCard/set', { updated: { c1: null } }, '0']] });
      await updateContact('c1', { calendarUri: null, schedulingUri: null } as never);
      const patch = mockRequest.mock.calls[0][0][0][1].update.c1;
      expect(patch).toEqual({ calendars: null, schedulingAddresses: null });
    });

    // The contact form sends the stored entries with its edit applied, and
    // the flat link beside them for the store (#110).
    it('updates with the entries a patch carries, not ones built from its flat links', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['ContactCard/set', { updated: { c1: null } }, '0']] });
      const calendars = {
        'work-cal': { kind: 'calendar', uri: 'https://moved', label: 'Work', pref: 1 },
        'home-cal': { kind: 'calendar', uri: 'https://home' },
      };
      await updateContact('c1', { calendars, calendarUri: 'https://moved' });
      const patch = mockRequest.mock.calls[0][0][0][1].update.c1;
      expect(patch).toEqual({ calendars });
    });
  });

  describe('getAllContacts', () => {
    it('namespaces cards and their book ids for shared accounts', async () => {
      session.accounts = {
        'acc-1': { name: 'me', isPersonal: true },
        'acc-team': { name: 'Team', isPersonal: false },
      };
      mockRequest
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/query', { ids: ['c1'], total: 1 }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/get', { list: [{ id: 'c1', addressBookIds: { default: true } }] }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/query', { ids: ['c9'], total: 1 }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/get', { list: [{ id: 'c9', addressBookIds: { default: true } }] }, '0']] });

      const cards = await getAllContacts();
      expect(cards[0]).toEqual({ id: 'c1', addressBookIds: { default: true } });
      expect(cards[1]).toMatchObject({
        id: 'acc-team:c9',
        originalId: 'c9',
        addressBookIds: { 'acc-team:default': true },
        accountId: 'acc-team',
        isShared: true,
      });
    });
  });

  describe('a shared account whose request fails', () => {
    it.each([['serverUnavailable', ['acc-team']], ['forbidden', []]])('names it to the caller on %s: %j', async (type, expected) => {
      session.accounts = { 'acc-1': { name: 'me', isPersonal: true }, 'acc-team': { name: 'Team', isPersonal: false } };
      mockRequest.mockImplementation(async ([[method, args]]: [[string, { accountId: string }]]) => ({
        methodResponses: [args.accountId === 'acc-team' ? ['error', { type }, '0'] : [method, { ids: [], list: [] }, '0']],
      }));
      const failed: string[] = [];
      await getAllContacts((id) => failed.push(id));
      expect(failed).toEqual(expected);
      failed.length = 0;
      await getAllAddressBooks((id) => failed.push(id));
      expect(failed).toEqual(expected);
    });
  });

  describe('createContact', () => {
    it('assigns a urn:uuid UID, then re-fetches the created card', async () => {
      const full = {
        id: 'c-new',
        uid: 'urn:uuid:whatever',
        addressBookIds: { 'ab-1': true },
        name: { components: [{ kind: 'given', value: 'Jane' }] },
      };
      mockRequest
        .mockResolvedValueOnce({
          methodResponses: [['ContactCard/set', { created: { 'new-contact': { id: 'c-new' } } }, '0']],
        })
        .mockResolvedValueOnce({
          methodResponses: [['ContactCard/get', { list: [full] }, '0']],
        });

      const result = await createContact(
        { name: { components: [{ kind: 'given', value: 'Jane' }] } },
        'ab-1',
      );

      expect(result).toEqual(full);
      const create = mockRequest.mock.calls[0][0][0][1].create['new-contact'];
      expect(create.addressBookIds).toEqual({ 'ab-1': true });
      expect(create.uid).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
      expect(mockRequest.mock.calls[1][0][0][0]).toBe('ContactCard/get');
      expect(mockRequest.mock.calls[1][0][0][1].ids).toEqual(['c-new']);
    });

    it('keeps an existing uid and strips client-only fields', async () => {
      mockRequest
        .mockResolvedValueOnce({
          methodResponses: [['ContactCard/set', { created: { 'new-contact': { id: 'c-new' } } }, '0']],
        })
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/get', { list: [] }, '0']] });

      const result = await createContact(
        { uid: 'urn:uuid:keep', isShared: true, accountName: 'x', name: { full: 'A' } },
        'ab-1',
      );
      const create = mockRequest.mock.calls[0][0][0][1].create['new-contact'];
      expect(create.uid).toBe('urn:uuid:keep');
      expect(create.isShared).toBeUndefined();
      expect(create.accountName).toBeUndefined();
      // Falls back to a client-side merge when the re-fetch comes back empty.
      expect(result).toMatchObject({ id: 'c-new', uid: 'urn:uuid:keep', name: { full: 'A' }, addressBookIds: { 'ab-1': true } });
    });

    it('throws the server description when the card is rejected', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/set', {
          notCreated: { 'new-contact': { type: 'invalidProperties', description: 'bad date', properties: ['anniversaries'] } },
        }, '0']],
      });
      await expect(createContact({ name: { full: 'A' } }, 'ab-1')).rejects.toThrow('bad date (anniversaries)');
    });
  });

  describe('updateContact', () => {
    it('should update contact fields', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/set', { updated: {} }, '0']],
      });

      await updateContact('c1', { kind: 'individual' });

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].update).toEqual({ c1: { kind: 'individual' } });
    });

    it('throws when the server refuses the update', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/set', { notUpdated: { c1: { type: 'forbidden', description: 'read-only book' } } }, '0']],
      });
      await expect(updateContact('c1', { kind: 'org' })).rejects.toThrow('read-only book');
    });

    it('routes to the given account', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['ContactCard/set', { updated: {} }, '0']] });
      await updateContact('c1', { kind: 'org' }, 'acc-team');
      expect(mockRequest.mock.calls[0][0][0][1].accountId).toBe('acc-team');
    });

    it.each(['1.0', '0.16'] as const)('leaves a cleared id, uid and addressBookIds out of the update on Stalwart %s', async (version) => {
      // What ContactCard/set answers to those keys set to null (1.0 contact/set.rs,
      // 0.16.23 set.rs): refused, or on 0.16 the card silently loses its UID.
      mockRequest.mockImplementation(async (calls: Array<[string, { update: Record<string, Record<string, unknown>> }, string]>) => {
        const update = calls[0][1].update.c1;
        const refuse = (property: string, description: string) =>
          ({ notUpdated: { c1: { type: 'invalidProperties', properties: [property], description } } });
        let answer: Record<string, unknown> = { updated: { c1: null } };
        if ('id' in update) answer = refuse('id', 'The id property is immutable.');
        else if (update.addressBookIds === null) answer = refuse('addressBookIds', 'Invalid patch operation for addressBookIds.');
        else if (update.uid === null && version === '1.0') answer = refuse('uid', 'You cannot change the UID of a contact.');
        return { methodResponses: [['ContactCard/set', answer, '0']] };
      });

      await updateContact('c1', {
        id: undefined, uid: null, addressBookIds: null, name: { full: 'Ann' },
      } as never);

      expect(mockRequest.mock.calls[0][0][0][1].update.c1).toEqual({ name: { full: 'Ann' } });
    });

    it('still sends a uid or addressBookIds that has a value', async () => {
      mockRequest.mockResolvedValue({ methodResponses: [['ContactCard/set', { updated: { c1: null } }, '0']] });
      await updateContact('c1', { uid: 'urn:uuid:1', addressBookIds: { ab: true } });
      expect(mockRequest.mock.calls[0][0][0][1].update.c1).toEqual({ uid: 'urn:uuid:1', addressBookIds: { ab: true } });
    });

    it('throws the SetError with its type and properties (0.16 refusing a blobId in media)', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/set', {
          notUpdated: { c1: { type: 'invalidProperties', description: 'blobIds in media is not supported.', properties: ['media'] } },
        }, '0']],
      });
      const error = await updateContact('c1', { media: { photo: { kind: 'photo', blobId: 'b' } } }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JMAPSetError);
      expect(error).toMatchObject({ type: 'invalidProperties', properties: ['media'] });
      // The message the form shows stays as it was.
      expect((error as Error).message).toBe('blobIds in media is not supported. (media)');
    });

    it('keeps the type of a refused create', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/set', {
          notCreated: { 'new-contact': { type: 'invalidProperties', description: 'blobIds in media is not supported.', properties: ['media'] } },
        }, '0']],
      });
      await expect(createContact({ name: { full: 'A' } }, 'ab-1'))
        .rejects.toMatchObject({ type: 'invalidProperties', properties: ['media'] });
    });
  });

  describe('getContactMedia', () => {
    it('reads only the media of the card', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/get', {
          list: [{ id: 'c1', media: { photo: { blobId: 'b', kind: 'photo', mediaType: 'image/jpeg' } } }],
        }, '0']],
      });
      expect(await getContactMedia('c1', 'acc-team')).toEqual({ photo: { blobId: 'b', kind: 'photo', mediaType: 'image/jpeg' } });
      expect(mockRequest.mock.calls[0][0][0]).toEqual(
        ['ContactCard/get', { accountId: 'acc-team', ids: ['c1'], properties: ['id', 'media'] }, '0'],
      );
    });

    it('tells a card without media from a card that is gone', async () => {
      mockRequest.mockResolvedValueOnce({ methodResponses: [['ContactCard/get', { list: [{ id: 'c1', media: null }] }, '0']] });
      expect(await getContactMedia('c1')).toBeNull();
      mockRequest.mockResolvedValueOnce({ methodResponses: [['ContactCard/get', { list: [], notFound: ['c1'] }, '0']] });
      expect(await getContactMedia('c1')).toBeUndefined();
    });
  });

  describe('deleteContacts', () => {
    it('should destroy contacts by ids and return the destroyed ones', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/set', { destroyed: ['c1', 'c2'] }, '0']],
      });

      const destroyed = await deleteContacts(['c1', 'c2']);

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].destroy).toEqual(['c1', 'c2']);
      expect(destroyed).toEqual(['c1', 'c2']);
    });

    it('returns only the destroyed subset on partial failure', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/set', { destroyed: ['c1'], notDestroyed: { c2: { type: 'forbidden' } } }, '0']],
      });
      expect(await deleteContacts(['c1', 'c2'])).toEqual(['c1']);
    });

    it('sends no more cards per request than the server takes, and goes on after a refused one', async () => {
      mockRequest
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/set', { destroyed: ['1', '2', '3'] }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['error', { type: 'serverFail' }, '0']] })
        .mockResolvedValueOnce({ methodResponses: [['ContactCard/set', { destroyed: ['7'] }, '0']] });
      expect(await deleteContacts(['1', '2', '3', '4', '5', '6', '7'])).toEqual(['1', '2', '3', '7']);
      expect(mockRequest.mock.calls.map((call) => call[0][0][1].destroy)).toEqual([['1', '2', '3'], ['4', '5', '6'], ['7']]);
    });

    it('throws when nothing was destroyed', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['ContactCard/set', { notDestroyed: { c1: { type: 'forbidden', description: 'nope' } } }, '0']],
      });
      await expect(deleteContacts(['c1'])).rejects.toThrow('nope');
    });
  });

  describe('createAddressBook', () => {
    it('creates a book and returns the created entity', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['AddressBook/set', { created: { 'new-book': { id: 'ab-9' } } }, '0']],
      });

      const book = await createAddressBook('Work');

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].create).toEqual({ 'new-book': { name: 'Work' } });
      expect(book).toEqual({ id: 'ab-9', name: 'Work' });
    });

    it('throws when the server refuses to create', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['AddressBook/set', { notCreated: { 'new-book': { description: 'nope' } } }, '0']],
      });
      await expect(createAddressBook('X')).rejects.toThrow('nope');
    });
  });

  describe('updateAddressBook', () => {
    it('forwards only settable properties and never isDefault', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['AddressBook/set', { updated: { 'ab-1': null } }, '0']],
      });

      await updateAddressBook('ab-1', { name: 'Renamed', isDefault: true, id: 'should-be-ignored' } as never);

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].update).toEqual({ 'ab-1': { name: 'Renamed' } });
    });
  });

  describe('setDefaultAddressBook', () => {
    it('uses onSuccessSetIsDefault', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['AddressBook/set', { updated: {} }, '0']],
      });
      await setDefaultAddressBook('ab-2');
      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1]).toEqual({ accountId: 'acc-1', onSuccessSetIsDefault: 'ab-2' });
    });

    it('throws on a method error', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['error', { type: 'invalidArguments', description: 'no such book' }, '0']],
      });
      await expect(setDefaultAddressBook('ab-x')).rejects.toThrow('no such book');
    });
  });

  describe('deleteAddressBook', () => {
    it('destroys the book by id', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['AddressBook/set', { destroyed: ['ab-1'] }, '0']],
      });

      await deleteAddressBook('ab-1');

      const call = mockRequest.mock.calls[0][0][0];
      expect(call[1].destroy).toEqual(['ab-1']);
      expect(call[1]).not.toHaveProperty('onDestroyRemoveContents');
    });

    it('takes the cards along when asked (RFC 9610 addressBookHasContents)', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['AddressBook/set', { destroyed: ['ab-1'] }, '0']],
      });
      await deleteAddressBook('ab-1', undefined, { removeContents: true });
      expect(mockRequest.mock.calls[0][0][0][1].onDestroyRemoveContents).toBe(true);
    });

    it('throws when destroy fails', async () => {
      mockRequest.mockResolvedValue({
        methodResponses: [['AddressBook/set', { notDestroyed: { 'ab-1': { description: 'in use' } } }, '0']],
      });
      await expect(deleteAddressBook('ab-1')).rejects.toThrow('in use');
    });
  });
});
