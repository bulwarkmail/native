import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../api/contacts', () => ({
  getAddressBooks: vi.fn(),
  getAllAddressBooks: vi.fn(),
  queryContacts: vi.fn(),
  getContacts: vi.fn(),
  getAllContacts: vi.fn(),
  createContact: vi.fn(),
  updateContact: vi.fn(),
  deleteContacts: vi.fn(),
  createAddressBook: vi.fn(),
  updateAddressBook: vi.fn(),
  deleteAddressBook: vi.fn(),
  setDefaultAddressBook: vi.fn(),
  setAddressBookShare: vi.fn(),
  getContactsInBook: vi.fn(),
  getContactMedia: vi.fn(),
  getContactsAccountId: () => 'acc-1',
  getContactCapableAccountIds: () => ['acc-1', 'acc-team'],
  namespaceId: (accountId: string, id: string) => `${accountId}:${id}`,
  stripClientFields: (c: Record<string, unknown>) => {
    const { originalId: _o, accountId: _a, accountName: _n, isShared: _s, ...rest } = c;
    return rest;
  },
}));

vi.mock('../../api/recent-recipients', () => ({
  queryRecentRecipients: vi.fn(),
  searchSentRecipients: vi.fn(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    isConnected: true,
    serverUrl: 'https://mail.example',
    getAccountCapability: vi.fn(),
    fetchBlobArrayBuffer: vi.fn(),
  },
}));

vi.mock('../../api/files', () => ({
  listPrincipals: vi.fn(),
  supportsSharing: vi.fn(() => true),
}));

vi.mock('../../api/blob', () => ({
  uploadBytes: vi.fn(),
  getBlobsAsBase64: vi.fn(),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAccountStore } from '../account-store';
import { useSettingsStore } from '../settings-store';
import * as contactsApi from '../../api/contacts';
import * as blobApi from '../../api/blob';
import * as filesApi from '../../api/files';
import { jmapClient } from '../../api/jmap-client';
import { resetContactBlobMediaRefusals } from '../../lib/contact-media';
import { cleanGroupMembers, memberKeyMatchesContact } from '../../lib/contact-related';
import * as recentApi from '../../api/recent-recipients';
import {
  useContactsStore,
  isTrustedSenderOnlyContact,
  normalizeSuggestions,
  selectVisibleContacts,
  selectGroupMembers,
  sortContactsByName,
  selectCreateTargetBookId,
  selectImportUidMatches,
  trustedSenderBookIds,
  CONTACTS_STALE_MS,
} from '../contacts-store';
import type { AddressBook, ContactCard } from '../../api/types';

const mockGetAddressBooks = contactsApi.getAddressBooks as ReturnType<typeof vi.fn>;
const mockGetAllAddressBooks = contactsApi.getAllAddressBooks as ReturnType<typeof vi.fn>;
const mockQueryContacts = contactsApi.queryContacts as ReturnType<typeof vi.fn>;
const mockGetContacts = contactsApi.getContacts as ReturnType<typeof vi.fn>;
const mockGetAllContacts = contactsApi.getAllContacts as ReturnType<typeof vi.fn>;
const mockCreateContact = contactsApi.createContact as ReturnType<typeof vi.fn>;
const mockUpdateContact = contactsApi.updateContact as ReturnType<typeof vi.fn>;
const mockDeleteContacts = contactsApi.deleteContacts as ReturnType<typeof vi.fn>;
const mockCreateAddressBook = contactsApi.createAddressBook as ReturnType<typeof vi.fn>;
const mockDeleteAddressBook = contactsApi.deleteAddressBook as ReturnType<typeof vi.fn>;
const mockSetDefaultAddressBook = contactsApi.setDefaultAddressBook as ReturnType<typeof vi.fn>;
const mockSetAddressBookShare = contactsApi.setAddressBookShare as ReturnType<typeof vi.fn>;
const mockGetContactsInBook = contactsApi.getContactsInBook as ReturnType<typeof vi.fn>;
const mockQueryRecent = recentApi.queryRecentRecipients as ReturnType<typeof vi.fn>;

const card = (id: string, extra: Partial<ContactCard> = {}): ContactCard =>
  ({ id, addressBookIds: { 'ab-1': true }, ...extra }) as ContactCard;

beforeEach(() => {
  vi.clearAllMocks();
  useContactsStore.getState().reset();
});

describe('contacts-store', () => {
  describe('fetchAddressBooks', () => {
    it('should load address books from every contacts-capable account', async () => {
      const books = [{ id: 'ab-1', name: 'Personal' }, { id: 'acc-team:ab', name: 'Team', isShared: true }];
      mockGetAllAddressBooks.mockResolvedValue(books);

      await useContactsStore.getState().fetchAddressBooks();

      expect(useContactsStore.getState().addressBooks).toEqual(books);
    });

    it('shares one in-flight request between concurrent callers', async () => {
      let resolve: (v: unknown) => void = () => {};
      mockGetAllAddressBooks.mockReturnValue(new Promise((r) => { resolve = r; }));
      const a = useContactsStore.getState().fetchAddressBooks();
      const b = useContactsStore.getState().fetchAddressBooks();
      resolve([{ id: 'ab-1', name: 'P' }]);
      await Promise.all([a, b]);
      expect(mockGetAllAddressBooks).toHaveBeenCalledTimes(1);
      expect(useContactsStore.getState().addressBooks).toHaveLength(1);
    });
  });

  describe('fetchContacts', () => {
    it('should query and fetch contacts with a filter', async () => {
      mockQueryContacts.mockResolvedValue(['c1', 'c2']);
      const contacts = [{ id: 'c1' }, { id: 'c2' }];
      mockGetContacts.mockResolvedValue(contacts);

      await useContactsStore.getState().fetchContacts({ text: 'john' });

      expect(useContactsStore.getState().contacts).toEqual(contacts);
      expect(useContactsStore.getState().loading).toBe(false);
    });

    it('should handle empty results', async () => {
      mockQueryContacts.mockResolvedValue([]);

      await useContactsStore.getState().fetchContacts({ text: 'nobody' });

      expect(useContactsStore.getState().contacts).toEqual([]);
      expect(mockGetContacts).not.toHaveBeenCalled();
    });

    it('loads every account without a filter', async () => {
      mockGetAllContacts.mockResolvedValue([{ id: 'c1' }, { id: 'acc-team:c2', isShared: true }]);
      await useContactsStore.getState().fetchContacts();
      expect(useContactsStore.getState().contacts).toHaveLength(2);
    });

    it('loads the address books with the cards when it has none, as after an account switch', async () => {
      const order: string[] = [];
      useContactsStore.setState({ addressBooks: [{ id: 'old', name: 'Other account' } as AddressBook] });
      useContactsStore.getState().reset();
      mockGetAllAddressBooks.mockImplementation(async () => { order.push('books'); return [{ id: 'ab-1', name: 'Personal' }]; });
      mockGetAllContacts.mockImplementation(async () => { order.push('contacts'); return [card('c1')]; });

      await useContactsStore.getState().fetchContacts();

      expect(useContactsStore.getState().addressBooks).toEqual([{ id: 'ab-1', name: 'Personal' }]);
      // Books first: AddressBook/get makes Stalwart mint the default book.
      expect(order).toEqual(['books', 'contacts']);

      // With books loaded, a reload of the cards leaves them alone.
      await useContactsStore.getState().fetchContacts();
      expect(mockGetAllAddressBooks).toHaveBeenCalledTimes(1);
    });

    it('waits for an in-flight address book load before querying', async () => {
      const order: string[] = [];
      let resolveBooks: (v: unknown) => void = () => {};
      mockGetAllAddressBooks.mockReturnValue(new Promise((r) => { resolveBooks = r; }));
      mockGetAllContacts.mockImplementation(async () => { order.push('contacts'); return []; });

      const books = useContactsStore.getState().fetchAddressBooks();
      const contacts = useContactsStore.getState().fetchContacts();
      expect(order).toEqual([]);
      order.push('books-resolved');
      resolveBooks([]);
      await Promise.all([books, contacts]);
      expect(order).toEqual(['books-resolved', 'contacts']);
    });
  });

  describe('a shared account whose request fails', () => {
    it('keeps its cards and books, and is asked again on the next open', async () => {
      const shared = { isShared: true, accountId: 'team' };
      const other = { isShared: true, accountId: 'gone' };
      useContactsStore.setState({
        addressBooks: [{ id: 'team:ab', name: 'Team', ...shared } as AddressBook, { id: 'gone:ab', name: 'Gone', ...other } as AddressBook],
        contacts: [card('c1'), card('team:c2', shared), card('gone:c3', other)],
      });
      mockGetAllAddressBooks.mockImplementation(async (onFailed) => { onFailed('team'); return [{ id: 'ab-1', name: 'P' }]; });
      mockGetAllContacts.mockImplementation(async (onFailed) => { onFailed('team'); return [card('c1')]; });

      await useContactsStore.getState().fetchAddressBooks();
      await useContactsStore.getState().fetchContacts();

      expect(useContactsStore.getState().addressBooks.map((b) => b.id)).toEqual(['ab-1', 'team:ab']);
      expect(useContactsStore.getState().contacts.map((c) => c.id)).toEqual(['c1', 'team:c2']);
      await useContactsStore.getState().fetchContactsIfStale();
      expect(mockGetAllContacts).toHaveBeenCalledTimes(2);
    });
  });

  describe('a change while the list loads', () => {
    // A load whose answer was read before the change, then one read after it.
    function loading(before: ContactCard[], after: ContactCard[]) {
      let answer: () => void = () => {};
      mockGetAllContacts
        .mockReturnValueOnce(new Promise((r) => { answer = () => r(before); }))
        .mockResolvedValueOnce(after);
      const done = useContactsStore.getState().fetchContacts();
      return { finish: async () => { answer(); await done; } };
    }
    beforeEach(() => {
      useContactsStore.setState({ addressBooks: [{ id: 'ab-1', name: 'Personal' } as AddressBook], contacts: [card('c1')] });
    });

    it('is loaded after it when it comes from the server', async () => {
      const load = loading([card('c1')], [card('c1'), card('c2')]);
      const change = useContactsStore.getState().handleStateChange({
        '@type': 'StateChange', changed: { 'acc-1': { ContactCard: 's2' } },
      });
      await load.finish();
      await change;
      expect(useContactsStore.getState().contacts.map((c) => c.id)).toEqual(['c1', 'c2']);
      expect(mockGetAllContacts).toHaveBeenCalledTimes(2);
    });

    it('keeps a contact created here in the list', async () => {
      const load = loading([card('c1')], [card('c1'), card('c2')]);
      mockCreateContact.mockResolvedValueOnce(card('c2'));
      await useContactsStore.getState().createContact({}, 'ab-1');
      const seen: string[][] = [];
      const off = useContactsStore.subscribe((s) => { seen.push(s.contacts.map((c) => c.id)); });
      await load.finish();
      off();
      expect(seen.every((ids) => ids.includes('c2'))).toBe(true);
      expect(mockGetAllContacts).toHaveBeenCalledTimes(2);
    });
  });

  describe('fetchContactsIfStale (PF6)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not download the cards again while the last full fetch is fresh', async () => {
      vi.useFakeTimers();
      mockGetAllContacts.mockResolvedValue([card('c1')]);
      await useContactsStore.getState().fetchContacts();
      expect(mockGetAllContacts).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(CONTACTS_STALE_MS - 1000);
      await useContactsStore.getState().fetchContactsIfStale();
      expect(mockGetAllContacts).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(2000);
      await useContactsStore.getState().fetchContactsIfStale();
      expect(mockGetAllContacts).toHaveBeenCalledTimes(2);
    });

    it('fetches when nothing was loaded this session, after a reset or after a filtered load', async () => {
      mockGetAllContacts.mockResolvedValue([card('c1')]);
      await useContactsStore.getState().fetchContactsIfStale();
      expect(mockGetAllContacts).toHaveBeenCalledTimes(1);

      useContactsStore.getState().reset();
      await useContactsStore.getState().fetchContactsIfStale();
      expect(mockGetAllContacts).toHaveBeenCalledTimes(2);

      mockQueryContacts.mockResolvedValue([]);
      await useContactsStore.getState().fetchContacts({ text: 'x' });
      await useContactsStore.getState().fetchContactsIfStale();
      expect(mockGetAllContacts).toHaveBeenCalledTimes(3);
    });

    it('retries on the next open when the last fetch failed', async () => {
      mockGetAllContacts.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([card('c1')]);
      await useContactsStore.getState().fetchContactsIfStale();
      expect(useContactsStore.getState().contactsFetchedAt).toBe(0);
      await useContactsStore.getState().fetchContactsIfStale();
      expect(mockGetAllContacts).toHaveBeenCalledTimes(2);
      expect(useContactsStore.getState().contacts).toHaveLength(1);
    });
  });

  describe('createContact', () => {
    it('should create and append to list', async () => {
      useContactsStore.setState({ contacts: [card('c1')], addressBooks: [{ id: 'ab-1', name: 'P' }] });
      const created = { id: 'c-new', addressBookIds: { 'ab-1': true } };
      mockCreateContact.mockResolvedValue(created);

      const result = await useContactsStore.getState().createContact({}, 'ab-1');

      expect(result).toEqual(created);
      expect(mockCreateContact).toHaveBeenCalledWith({}, 'ab-1', undefined);
      expect(useContactsStore.getState().contacts).toHaveLength(2);
    });

    // The group made through Add to group showed twice until a restart.
    it('keeps one copy when the reload after the push brought the card in first', async () => {
      useContactsStore.setState({ contacts: [card('c1')], addressBooks: [{ id: 'ab-1', name: 'P' }] });
      const created = { id: 'g-new', kind: 'group', addressBookIds: { 'ab-1': true } };
      mockCreateContact.mockImplementation(async () => {
        useContactsStore.setState({ contacts: [card('c1'), { ...created } as any] });
        return created;
      });

      await useContactsStore.getState().createContact({ kind: 'group' }, 'ab-1');

      expect(useContactsStore.getState().contacts.map((c) => c.id)).toEqual(['c1', 'g-new']);
    });

    it('routes a shared book to its account and namespaces the result', async () => {
      useContactsStore.setState({
        addressBooks: [
          { id: 'ab-1', name: 'P' },
          { id: 'acc-team:ab', originalId: 'ab', name: 'Team', accountId: 'acc-team', accountName: 'Team', isShared: true },
        ],
      });
      mockCreateContact.mockResolvedValue({ id: 'c9', addressBookIds: { ab: true } });

      const result = await useContactsStore.getState().createContact({ name: { full: 'X' } }, 'acc-team:ab');

      expect(mockCreateContact).toHaveBeenCalledWith({ name: { full: 'X' } }, 'ab', 'acc-team');
      expect(result).toMatchObject({
        id: 'acc-team:c9', originalId: 'c9', accountId: 'acc-team', isShared: true, addressBookIds: { 'acc-team:ab': true },
      });
    });
  });

  describe('updateContact', () => {
    it('should update and merge changes in state', async () => {
      useContactsStore.setState({ contacts: [card('c1', { kind: 'individual' })] });
      mockUpdateContact.mockResolvedValue(undefined);

      await useContactsStore.getState().updateContact('c1', { kind: 'org' });

      expect(useContactsStore.getState().contacts[0].kind).toBe('org');
      expect(mockUpdateContact).toHaveBeenCalledWith('c1', { kind: 'org' }, undefined);
    });

    it('drops properties patched to null locally', async () => {
      useContactsStore.setState({ contacts: [card('c1', { phones: { p1: { number: '1' } } })] });
      mockUpdateContact.mockResolvedValue(undefined);
      await useContactsStore.getState().updateContact('c1', { phones: null } as never);
      expect(useContactsStore.getState().contacts[0].phones).toBeUndefined();
    });

    // What the contact form sends after the first calendar link is emptied:
    // the entries that are left, and the link now read from them (#110).
    it('keeps the calendar entries and the links read from them in step', async () => {
      useContactsStore.setState({ contacts: [card('c1', {
        calendars: { a: { kind: 'calendar', uri: 'https://a' }, b: { kind: 'calendar', uri: 'https://b' } },
        schedulingAddresses: { s: { uri: 'mailto:s@x' } },
        calendarUri: 'https://a',
        schedulingUri: 'mailto:s@x',
      })] });
      mockUpdateContact.mockResolvedValue(undefined);
      await useContactsStore.getState().updateContact('c1', {
        calendars: { b: { kind: 'calendar', uri: 'https://b' } }, calendarUri: 'https://b',
        schedulingAddresses: null, schedulingUri: null,
      } as never);
      const stored = useContactsStore.getState().contacts[0];
      expect(stored.calendars).toEqual({ b: { kind: 'calendar', uri: 'https://b' } });
      expect(stored.calendarUri).toBe('https://b');
      expect(stored).not.toHaveProperty('schedulingAddresses');
      expect(stored).not.toHaveProperty('schedulingUri');
    });

    it('does not apply changes the server refused', async () => {
      useContactsStore.setState({ contacts: [card('c1', { kind: 'individual' })] });
      mockUpdateContact.mockRejectedValue(new Error('read-only'));
      await expect(useContactsStore.getState().updateContact('c1', { kind: 'org' })).rejects.toThrow('read-only');
      expect(useContactsStore.getState().contacts[0].kind).toBe('individual');
    });

    it('de-namespaces book ids and routes shared cards to their account', async () => {
      useContactsStore.setState({
        contacts: [card('acc-team:c1', { originalId: 'c1', accountId: 'acc-team', isShared: true })],
      });
      mockUpdateContact.mockResolvedValue(undefined);
      await useContactsStore.getState().updateContact('acc-team:c1', { addressBookIds: { 'acc-team:ab': true } });
      expect(mockUpdateContact).toHaveBeenCalledWith('c1', { addressBookIds: { ab: true } }, 'acc-team');
    });
  });

  describe('contact photos', () => {
    const PHOTO_URI = 'data:image/jpeg;base64,/9j/4AAQ';
    const mockCapability = jmapClient.getAccountCapability as ReturnType<typeof vi.fn>;
    const mockUpload = blobApi.uploadBytes as ReturnType<typeof vi.fn>;
    const mockFetchBlob = jmapClient.fetchBlobArrayBuffer as ReturnType<typeof vi.fn>;
    const mockGetMedia = contactsApi.getContactMedia as ReturnType<typeof vi.fn>;
    const blobCapability = (version: '1.0' | '0.16') => ({
      supportedTypeNames: version === '1.0'
        ? ['Email', 'Thread', 'SieveScript', 'CalendarEvent', 'ContactCard']
        : ['Email', 'Thread', 'SieveScript'],
    });
    const newPhoto = { media: { photo: { kind: 'photo', uri: PHOTO_URI, mediaType: 'image/jpeg' } } };

    beforeEach(() => {
      resetContactBlobMediaRefusals();
    });

    it('uploads a newly picked photo and sends its blobId on Stalwart 1.0', async () => {
      mockCapability.mockReturnValue(blobCapability('1.0'));
      mockUpload.mockResolvedValue({ blobId: 'eavlk-up', type: 'image/jpeg', size: 4 });
      useContactsStore.setState({ contacts: [card('c1')] });
      mockUpdateContact.mockResolvedValue(undefined);

      await useContactsStore.getState().updateContact('c1', newPhoto, { photoKey: 'photo' });

      expect(mockUpload.mock.calls[0][2]).toBe('acc-1');
      expect(mockUpdateContact).toHaveBeenCalledWith(
        'c1', { media: { photo: { kind: 'photo', blobId: 'eavlk-up', mediaType: 'image/jpeg' } } }, undefined,
      );
      // The list shows the picked photo right away.
      expect(useContactsStore.getState().contacts[0].media?.photo?.uri).toBe(PHOTO_URI);
    });

    it('sends the data: URI on 0.16, also for a new contact', async () => {
      mockCapability.mockReturnValue(blobCapability('0.16'));
      useContactsStore.setState({ contacts: [card('c1')], addressBooks: [{ id: 'ab-1', name: 'P' }] });
      mockUpdateContact.mockResolvedValue(undefined);
      mockCreateContact.mockResolvedValue({ id: 'c2', addressBookIds: { 'ab-1': true } });

      await useContactsStore.getState().updateContact('c1', newPhoto, { photoKey: 'photo' });
      await useContactsStore.getState().createContact({ name: { full: 'N' }, ...newPhoto }, 'ab-1', { photoKey: 'photo' });

      expect(mockUpload).not.toHaveBeenCalled();
      expect(mockUpdateContact).toHaveBeenCalledWith('c1', newPhoto, undefined);
      expect(mockCreateContact).toHaveBeenCalledWith({ name: { full: 'N' }, ...newPhoto }, 'ab-1', undefined);
    });

    it('reads the media of the card as the server has it now', async () => {
      useContactsStore.setState({
        contacts: [card('acc-team:c1', { originalId: 'c1', accountId: 'acc-team', isShared: true })],
      });
      mockGetMedia.mockResolvedValueOnce({ photo: { blobId: 'b', kind: 'photo' } });
      expect(await useContactsStore.getState().fetchContactMedia('acc-team:c1'))
        .toEqual({ media: { photo: { blobId: 'b', kind: 'photo' } } });
      expect(mockGetMedia).toHaveBeenCalledWith('c1', 'acc-team');

      mockGetMedia.mockResolvedValueOnce(null);
      expect(await useContactsStore.getState().fetchContactMedia('acc-team:c1')).toEqual({ media: undefined });
      // Gone, or the request failed: the form falls back to its own copy.
      mockGetMedia.mockResolvedValueOnce(undefined);
      expect(await useContactsStore.getState().fetchContactMedia('acc-team:c1')).toBeNull();
      mockGetMedia.mockRejectedValueOnce(new Error('offline'));
      expect(await useContactsStore.getState().fetchContactMedia('acc-team:c1')).toBeNull();
    });

    it('sends the bytes of a blob photo when moving a card to another account (Stalwart 1.0)', async () => {
      useContactsStore.setState({
        addressBooks: [
          { id: 'ab-1', name: 'P' },
          { id: 'acc-team:ab', originalId: 'ab', name: 'Team', accountId: 'acc-team', accountName: 'Team', isShared: true },
        ],
        contacts: [card('c1', { media: { photo: { blobId: 'b-photo', kind: 'photo', mediaType: 'image/jpeg' } } })],
      });
      mockGetMedia.mockResolvedValueOnce({ photo: { blobId: 'b-photo', kind: 'photo', mediaType: 'image/jpeg' } });
      mockFetchBlob.mockResolvedValue(new Uint8Array([0xff, 0xd8]).buffer);
      mockCreateContact.mockResolvedValue({ id: 'c9', addressBookIds: { ab: true } });
      mockDeleteContacts.mockResolvedValue(['c1']);

      await useContactsStore.getState().moveContactsToAddressBook(['c1'], 'acc-team:ab');

      expect(mockFetchBlob).toHaveBeenCalledWith('b-photo', 'photo', 'image/jpeg', 'acc-1');
      expect(mockCreateContact.mock.calls[0][0].media).toEqual({
        photo: { kind: 'photo', mediaType: 'image/jpeg', uri: 'data:image/jpeg;base64,/9g=' },
      });
      expect(mockDeleteContacts).toHaveBeenCalledWith(['c1'], undefined);
    });

    it('moves a card listed from the cache with its photo, and not at all when the photo cannot be read', async () => {
      useContactsStore.setState({
        addressBooks: [
          { id: 'acc-team:ab', originalId: 'ab', name: 'Team', accountId: 'acc-team', accountName: 'Team', isShared: true },
        ],
        contacts: [card('c1')],
      });
      mockCreateContact.mockResolvedValue({ id: 'c9', addressBookIds: { ab: true } });
      mockDeleteContacts.mockResolvedValue(['c1']);

      mockGetMedia.mockRejectedValueOnce(new Error('offline'));
      await expect(useContactsStore.getState().moveContactsToAddressBook(['c1'], 'acc-team:ab')).rejects.toThrow('offline');
      expect(mockCreateContact).not.toHaveBeenCalled();
      expect(mockDeleteContacts).not.toHaveBeenCalled();

      const photo = { kind: 'photo', uri: 'data:image/jpeg;base64,/9g=' };
      mockGetMedia.mockResolvedValueOnce({ photo });
      await useContactsStore.getState().moveContactsToAddressBook(['c1'], 'acc-team:ab');
      expect(mockCreateContact.mock.calls[0][0].media).toEqual({ photo });
    });
  });

  describe('deleteContact', () => {
    it('should remove from list and clean group members', async () => {
      useContactsStore.setState({
        contacts: [
          card('c1', { uid: 'urn:uuid:u1' }),
          card('c2'),
          card('g1', { kind: 'group', members: { u1: true, c2: true } }),
        ],
      });
      mockDeleteContacts.mockResolvedValue(['c1']);

      await useContactsStore.getState().deleteContact('c1');

      const contacts = useContactsStore.getState().contacts;
      expect(contacts.map((c) => c.id)).toEqual(['c2', 'g1']);
      expect(contacts[1].members).toEqual({ c2: true });
    });

    it('keeps what changed in the list while the delete was on its way', async () => {
      useContactsStore.setState({ contacts: [card('c1'), card('c2'), card('c3')] });
      let deleted: (ids: string[]) => void = () => {};
      mockDeleteContacts.mockReturnValueOnce(new Promise((r) => { deleted = r; }));
      const first = useContactsStore.getState().deleteContact('c1');

      mockDeleteContacts.mockResolvedValueOnce(['c2']);
      await useContactsStore.getState().deleteContact('c2');
      mockUpdateContact.mockResolvedValue(undefined);
      await useContactsStore.getState().updateContact('c3', { kind: 'org' });
      deleted(['c1']);
      await first;

      expect(useContactsStore.getState().contacts).toEqual([card('c3', { kind: 'org' })]);
    });
  });

  describe('bulkDelete', () => {
    it('only drops the ids the server destroyed', async () => {
      useContactsStore.setState({ contacts: [card('c1'), card('c2'), card('c3')] });
      mockDeleteContacts.mockResolvedValue(['c1', 'c3']);

      await useContactsStore.getState().bulkDelete(['c1', 'c2', 'c3']);

      expect(useContactsStore.getState().contacts.map((c) => c.id)).toEqual(['c2']);
      expect(useContactsStore.getState().error).toMatch(/1 contact/);
    });

    it('saves the related contacts of the cards that named a deleted one', async () => {
      const relation = { relation: { spouse: true } };
      useContactsStore.setState({
        addressBooks: [
          { id: 'ab-1', name: 'P' },
          { id: 'acc-team:ro', name: 'Team', isShared: true, myRights: { mayWrite: false } },
        ] as AddressBook[],
        contacts: [
          card('c1', { uid: 'u1' }),
          card('c2', { uid: 'u2' }),
          card('c3', { relatedTo: { u1: relation, u2: relation, u4: relation } }),
          card('acc-team:c5', {
            originalId: 'c5', accountId: 'acc-team', isShared: true,
            addressBookIds: { 'acc-team:ro': true }, relatedTo: { u1: relation },
          }),
        ],
      });
      mockDeleteContacts.mockResolvedValue(['c1', 'c2']);
      mockUpdateContact.mockResolvedValue(undefined);

      await useContactsStore.getState().bulkDelete(['c1', 'c2']);

      expect(mockUpdateContact.mock.calls).toEqual([['c3', { relatedTo: { u4: relation } }, undefined]]);
    });

    it('groups cards by account', async () => {
      useContactsStore.setState({
        contacts: [card('c1'), card('acc-team:c2', { originalId: 'c2', accountId: 'acc-team', isShared: true })],
      });
      mockDeleteContacts.mockImplementation(async (ids: string[]) => ids);
      await useContactsStore.getState().bulkDelete(['c1', 'acc-team:c2']);
      expect(mockDeleteContacts).toHaveBeenCalledWith(['c1'], undefined);
      expect(mockDeleteContacts).toHaveBeenCalledWith(['c2'], 'acc-team');
      expect(useContactsStore.getState().contacts).toEqual([]);
    });
  });

  describe('importContacts', () => {
    it('reports imported and failed counts', async () => {
      useContactsStore.setState({ addressBooks: [{ id: 'ab-1', name: 'P' }] });
      mockCreateContact
        .mockResolvedValueOnce({ id: 'n1', addressBookIds: { 'ab-1': true } })
        .mockRejectedValueOnce(new Error('invalid'));
      const result = await useContactsStore.getState().importContacts(
        [{ id: 'import-1', name: { full: 'A' } }, { id: 'import-2', name: { full: 'B' } }],
        'ab-1',
      );
      expect(result).toEqual({
        imported: 1, updated: 0, failed: 1, failures: [{ name: 'B', reason: 'invalid' }],
      });
      expect(useContactsStore.getState().contacts).toHaveLength(1);
    });

    // Re-importing the app's own export: Stalwart refuses a second card with
    // a UID the account has ("Contact with UID ... already exists").
    it('updates a card whose UID the account already has instead of creating it', async () => {
      useContactsStore.setState({
        addressBooks: [{ id: 'ab-1', name: 'P' }],
        contacts: [card('c1', { uid: 'urn:uuid:aaa', name: { full: 'Old' } })],
      });
      const result = await useContactsStore.getState().importContacts(
        [{ id: 'import-1', uid: 'urn:uuid:aaa', addressBookIds: { x: true }, name: { full: 'New' } }],
        'ab-1',
        new Set(['urn:uuid:aaa']),
      );
      expect(mockCreateContact).not.toHaveBeenCalled();
      expect(mockUpdateContact).toHaveBeenCalledWith('c1', { name: { full: 'New' } }, undefined);
      expect(result).toMatchObject({ imported: 0, updated: 1, failed: 0 });
      expect(useContactsStore.getState().contacts[0].name?.full).toBe('New');
    });

    it('updates the card the server names when the list does not hold it', async () => {
      useContactsStore.setState({ addressBooks: [{ id: 'ab-1', name: 'P' }] });
      mockCreateContact.mockRejectedValueOnce(
        new Error('Contact with UID urn:uuid:bbb already exists with id m. (uid)'),
      );
      mockGetAllContacts.mockResolvedValue([]);
      const result = await useContactsStore.getState().importContacts(
        [{ id: 'import-1', uid: 'urn:uuid:bbb', name: { full: 'B' } }],
        'ab-1',
        new Set(['urn:uuid:bbb']),
      );
      expect(mockUpdateContact).toHaveBeenCalledWith('m', { name: { full: 'B' } }, undefined);
      expect(result).toMatchObject({ imported: 0, updated: 1, failed: 0, failures: [] });
    });

    // Another app's export numbers its cards "1", "2": the same UID can be
    // another contact, which the import replaced wholesale without asking.
    it('replaces a card with the same UID only when the user chose to', async () => {
      useContactsStore.setState({
        addressBooks: [{ id: 'ab-1', name: 'P' }],
        contacts: [card('c1', { uid: '1', name: { full: 'Anna' } }), card('c2', { uid: '2', name: { full: 'Ben' } })],
      });
      mockCreateContact.mockRejectedValueOnce(new Error('Contact with UID 3 already exists with id c9. (uid)'));
      const result = await useContactsStore.getState().importContacts(
        [
          { id: 'import-1', uid: '1', name: { full: 'Carla' } },
          { id: 'import-2', uid: '2', name: { full: 'Ben B.' } },
          { id: 'import-3', uid: '3', name: { full: 'Dora' } },
        ],
        'ab-1',
        new Set(['2']),
      );
      expect(mockUpdateContact).toHaveBeenCalledTimes(1);
      expect(mockUpdateContact).toHaveBeenCalledWith('c2', { name: { full: 'Ben B.' } }, undefined);
      expect(result).toMatchObject({ imported: 0, updated: 1, failed: 2 });
      expect(result.failures.map((f) => f.name)).toEqual(['Carla', 'Dora']);
      expect(useContactsStore.getState().contacts.map((c) => c.name?.full)).toEqual(['Anna', 'Ben B.']);
    });

    it('tells the import sheet which cards an import would replace, in the target book\'s account', () => {
      const state = {
        addressBooks: [
          { id: 'ab-1', name: 'P' },
          { id: 'acc-team:ab-9', originalId: 'ab-9', name: 'Team', isShared: true, accountId: 'acc-team' },
        ] as AddressBook[],
        contacts: [
          card('c1', { uid: '1' }),
          card('acc-team:t1', { uid: '2', isShared: true, accountId: 'acc-team' }),
        ],
      };
      const incoming = [{ uid: '1' }, { uid: '2' }, { uid: '3' }, {}];
      expect([...selectImportUidMatches(state, incoming, 'ab-1')].map(([i, c]) => [i, c.id])).toEqual([[0, 'c1']]);
      expect([...selectImportUidMatches(state, incoming, 'acc-team:ab-9')].map(([i, c]) => [i, c.id]))
        .toEqual([[1, 'acc-team:t1']]);
    });
  });

  describe('address books', () => {
    it('deleting a book drops its cards from the cache', async () => {
      useContactsStore.setState({
        addressBooks: [{ id: 'ab-1', name: 'P' }, { id: 'ab-2', name: 'Q' }],
        contacts: [card('c1'), card('c2', { addressBookIds: { 'ab-2': true } })],
      });
      mockDeleteAddressBook.mockResolvedValue(undefined);
      await useContactsStore.getState().deleteAddressBook('ab-2');
      // A book that still holds cards is refused without it (Stalwart 1.0).
      expect(mockDeleteAddressBook).toHaveBeenCalledWith('ab-2', undefined, { removeContents: true });
      expect(useContactsStore.getState().addressBooks.map((b) => b.id)).toEqual(['ab-1']);
      expect(useContactsStore.getState().contacts.map((c) => c.id)).toEqual(['c1']);
    });

    it('setDefaultAddressBook flips the flag on siblings', async () => {
      useContactsStore.setState({
        addressBooks: [{ id: 'ab-1', name: 'P', isDefault: true }, { id: 'ab-2', name: 'Q' }],
      });
      mockSetDefaultAddressBook.mockResolvedValue(undefined);
      await useContactsStore.getState().setDefaultAddressBook('ab-2');
      expect(mockSetDefaultAddressBook).toHaveBeenCalledWith('ab-2', undefined);
      expect(useContactsStore.getState().addressBooks.map((b) => !!b.isDefault)).toEqual([false, true]);
    });

    it('shareAddressBook writes to the account the book is in and keeps the shares', async () => {
      const read = { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false };
      useContactsStore.setState({
        addressBooks: [
          { id: 'ab-1', name: 'P', shareWith: { bob: read } },
          { id: 'acc-team:ab', originalId: 'ab', accountId: 'acc-team', name: 'Team', isShared: true },
        ],
      });
      mockSetAddressBookShare.mockResolvedValue(undefined);
      await useContactsStore.getState().shareAddressBook('ab-1', 'carol', read);
      expect(mockSetAddressBookShare).toHaveBeenCalledWith('ab-1', 'carol', read, 'acc-1');
      await useContactsStore.getState().shareAddressBook('ab-1', 'bob', null);
      expect(useContactsStore.getState().addressBooks[0].shareWith).toEqual({ carol: read });
      await useContactsStore.getState().shareAddressBook('acc-team:ab', 'carol', read);
      expect(mockSetAddressBookShare).toHaveBeenLastCalledWith('ab', 'carol', read, 'acc-team');
    });

    it('getDefaultAddressBookId prefers the default own book', () => {
      useContactsStore.setState({
        addressBooks: [
          { id: 'acc-team:ab', name: 'Team', isShared: true, isDefault: true },
          { id: 'ab-1', name: 'P' },
          { id: 'ab-2', name: 'Q', isDefault: true },
        ],
      });
      expect(useContactsStore.getState().getDefaultAddressBookId()).toBe('ab-2');
    });

    it('getDefaultAddressBookId takes the shared book the user made their default', () => {
      const rights = { mayRead: true, mayWrite: true, mayShare: false, mayDelete: false };
      useAccountStore.setState({ activeAccountId: 'login-1' });
      useSettingsStore.setState({ sharedCollectionDefaults: { 'book:login-1': 'acc-team:ab' } });
      const books = [
        { id: 'ab-1', name: 'P', isDefault: true },
        { id: 'acc-team:ab', originalId: 'ab', accountId: 'acc-team', name: 'Team', isShared: true, myRights: rights },
      ];
      useContactsStore.setState({ addressBooks: books });
      expect(useContactsStore.getState().getDefaultAddressBookId()).toBe('acc-team:ab');

      // No longer writable: the own default.
      useContactsStore.setState({ addressBooks: [books[0], { ...books[1], myRights: { ...rights, mayWrite: false } }] });
      expect(useContactsStore.getState().getDefaultAddressBookId()).toBe('ab-1');
      useAccountStore.setState({ activeAccountId: null });
      useSettingsStore.setState({ sharedCollectionDefaults: {} });
    });
  });

  describe('groups', () => {
    it('addContactsToGroup references members by uid', async () => {
      useContactsStore.setState({
        contacts: [
          card('g1', { kind: 'group', members: { existing: true } }),
          card('c1', { uid: 'urn:uuid:u1' }),
          card('c2'),
        ],
      });
      mockUpdateContact.mockResolvedValue(undefined);
      await useContactsStore.getState().addContactsToGroup('g1', ['c1', 'c2']);
      expect(mockUpdateContact).toHaveBeenCalledWith(
        'g1', { members: { existing: true, 'urn:uuid:u1': true, c2: true } }, undefined,
      );
    });

    it('createGroup creates a kind=group card in the default book', async () => {
      useContactsStore.setState({
        addressBooks: [{ id: 'ab-1', name: 'P', isDefault: true }],
        contacts: [card('c1', { uid: 'u1' })],
      });
      mockCreateContact.mockResolvedValue({ id: 'g1', kind: 'group', addressBookIds: { 'ab-1': true } });
      await useContactsStore.getState().createGroup('Sales', ['c1']);
      expect(mockCreateContact).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'group', members: { u1: true }, name: expect.objectContaining({ full: 'Sales' }) }),
        'ab-1',
        undefined,
      );
    });

    it('getGroupRecipients dedupes addresses case-insensitively', () => {
      useContactsStore.setState({
        contacts: [
          card('g1', { kind: 'group', members: { c1: true, c2: true, c3: true } }),
          card('c1', { name: { full: 'A' }, emails: { e: { address: 'a@x.com' } } }),
          card('c2', { name: { full: 'A2' }, emails: { e: { address: 'A@X.COM' } } }),
          card('c3', { name: { full: 'B <b@x.com>' }, emails: { e: { address: 'b@x.com' } } }),
        ],
      });
      expect(useContactsStore.getState().getGroupRecipients('g1')).toEqual([
        { name: 'A', email: 'a@x.com' },
        { name: 'B', email: 'b@x.com' },
      ]);
    });
  });

  describe('renameKeyword', () => {
    it('rewrites the keyword on every affected card', async () => {
      useContactsStore.setState({
        contacts: [card('c1', { keywords: { Old: true, Keep: true } }), card('c2', { keywords: { Other: true } })],
        selectedCategory: { type: 'keyword', keyword: 'Old' },
      });
      mockUpdateContact.mockResolvedValue(undefined);
      await useContactsStore.getState().renameKeyword('Old', 'New');
      expect(mockUpdateContact).toHaveBeenCalledTimes(1);
      expect(mockUpdateContact).toHaveBeenCalledWith('c1', { keywords: { Keep: true, New: true } }, undefined);
      expect(useContactsStore.getState().selectedCategory).toEqual({ type: 'keyword', keyword: 'New' });
    });
  });

  describe('deleting a category (removeKeyword / addKeyword)', () => {
    it('takes the category off every card that has it and puts it back on those on Undo', async () => {
      useContactsStore.setState({
        contacts: [
          card('c1', { keywords: { Gone: true, Keep: true } }),
          card('c2', { keywords: { Gone: true } }),
          card('c3', { keywords: { Other: true } }),
        ],
        selectedCategory: { type: 'keyword', keyword: 'Gone' },
      });
      mockUpdateContact.mockResolvedValue(undefined);
      const { ids, failed } = await useContactsStore.getState().removeKeyword('Gone');
      expect(ids).toEqual(['c1', 'c2']);
      expect(failed).toEqual([]);
      expect(mockUpdateContact).toHaveBeenCalledWith('c1', { keywords: { Keep: true } }, undefined);
      expect(mockUpdateContact).toHaveBeenCalledWith('c2', { keywords: {} }, undefined);
      expect(mockUpdateContact).toHaveBeenCalledTimes(2);
      expect(useContactsStore.getState().selectedCategory).toEqual({ type: 'all' });

      mockUpdateContact.mockClear();
      await useContactsStore.getState().addKeyword('Gone', ids);
      expect(mockUpdateContact).toHaveBeenCalledWith('c1', { keywords: { Keep: true, Gone: true } }, undefined);
      expect(mockUpdateContact).toHaveBeenCalledWith('c2', { keywords: { Gone: true } }, undefined);
      expect(useContactsStore.getState().contacts.find((c) => c.id === 'c3')?.keywords).toEqual({ Other: true });
    });

    it('goes on past a contact that cannot be changed and names it', async () => {
      useContactsStore.setState({
        contacts: [
          card('c1', { keywords: { Gone: true } }),
          card('c2', { keywords: { Gone: true }, name: { full: 'Read Only' } }),
          card('c3', { keywords: { Gone: true } }),
        ],
      });
      mockUpdateContact.mockImplementation(async (id: string) => {
        if (id === 'c2') throw new Error('forbidden');
      });

      expect(await useContactsStore.getState().removeKeyword('Gone')).toEqual({ ids: ['c1', 'c3'], failed: ['Read Only'] });
      expect(useContactsStore.getState().contacts.map((c) => c.keywords)).toEqual([{}, { Gone: true }, {}]);
    });
  });

  describe('autocomplete', () => {
    it('merges contacts, groups and recent recipients without duplicates', async () => {
      useContactsStore.setState({
        contacts: [
          card('c1', { name: { full: 'Jane Doe' }, emails: { e: { address: 'jane@x.com' } } }),
          card('g1', { kind: 'group', name: { full: 'Jane fans' }, members: { c1: true } }),
        ],
      });
      mockQueryRecent.mockResolvedValue([
        { name: 'Jane Doe', email: 'JANE@x.com' },
        { name: 'Janet', email: 'janet@x.com' },
      ]);
      await useContactsStore.getState().loadRecentRecipients('sent-1');
      expect(mockQueryRecent).toHaveBeenCalledWith('sent-1', 300);

      const results = useContactsStore.getState().getAutocomplete('jan');
      expect(results).toEqual([
        { name: 'Jane Doe', email: 'jane@x.com' },
        { name: 'Jane fans', email: '', group: { id: 'g1', memberCount: 1 } },
        { name: 'Janet', email: 'janet@x.com' },
      ]);
    });

    it('loadRecentRecipients is a no-op once loaded', async () => {
      mockQueryRecent.mockResolvedValue([]);
      await useContactsStore.getState().loadRecentRecipients('sent-1');
      await useContactsStore.getState().loadRecentRecipients('sent-1');
      expect(mockQueryRecent).toHaveBeenCalledTimes(1);
    });

    it('findContactByEmail matches case-insensitively and accepts a mailbox', () => {
      useContactsStore.setState({
        contacts: [card('c1', { emails: { e: { address: 'Jane@X.com' } } })],
      });
      expect(useContactsStore.getState().findContactByEmail('jane@x.com')?.id).toBe('c1');
      expect(useContactsStore.getState().findContactByEmail('Jane <JANE@x.com>')?.id).toBe('c1');
      expect(useContactsStore.getState().findContactByEmail('nobody@x.com')).toBeUndefined();
    });
  });

  describe('trusted senders', () => {
    it('add-after-load waits for the in-flight passive load', async () => {
      let resolveBooks: (v: unknown) => void = () => {};
      mockGetAddressBooks.mockReturnValue(new Promise((r) => { resolveBooks = r; }));
      mockGetContactsInBook.mockResolvedValue([]);
      mockCreateContact.mockResolvedValue({ id: 't1' });

      const passive = useContactsStore.getState().loadTrustedSendersBook();
      const add = useContactsStore.getState().addToTrustedSendersBook('Jane <Jane@X.com>');
      resolveBooks([{ id: 'ab-ts-b', name: 'Trusted Senders' }, { id: 'ab-ts-a', name: 'Trusted Senders' }]);
      await Promise.all([passive, add]);

      expect(mockGetAddressBooks).toHaveBeenCalledTimes(1);
      // Duplicate books: the lowest id wins on every client (#730).
      expect(useContactsStore.getState().trustedSendersBookId).toBe('ab-ts-a');
      expect(mockCreateContact).toHaveBeenCalledWith(
        { name: { full: 'Jane' }, emails: { email: { address: 'jane@x.com' } } },
        'ab-ts-a',
      );
      expect(useContactsStore.getState().trustedSenderEmails).toEqual(['jane@x.com']);
    });

    it('creates the book on first add when the passive load found none', async () => {
      mockGetAddressBooks.mockResolvedValue([]);
      mockCreateAddressBook.mockResolvedValue({ id: 'ab-new', name: 'Trusted Senders' });
      mockGetContactsInBook.mockResolvedValue([]);
      mockCreateContact.mockResolvedValue({ id: 't1' });

      await useContactsStore.getState().loadTrustedSendersBook();
      expect(useContactsStore.getState().trustedSendersBookId).toBeNull();
      expect(mockCreateAddressBook).not.toHaveBeenCalled();

      await useContactsStore.getState().addToTrustedSendersBook('x@y.com');
      expect(mockCreateAddressBook).toHaveBeenCalledWith('Trusted Senders');
      expect(useContactsStore.getState().trustedSendersBookId).toBe('ab-new');
    });

    it('removeFromTrustedSendersBook deletes the matching card', async () => {
      useContactsStore.setState({ trustedSendersBookId: 'ab-ts', trustedSenderEmails: ['x@y.com', 'z@y.com'] });
      mockGetContactsInBook.mockResolvedValue([
        card('t1', { emails: { e: { address: 'X@y.com' } }, addressBookIds: { 'ab-ts': true } }),
        card('t2', { emails: { e: { address: 'z@y.com' } }, addressBookIds: { 'ab-ts': true } }),
      ]);
      mockDeleteContacts.mockResolvedValue(['t1']);
      await useContactsStore.getState().removeFromTrustedSendersBook('Someone <x@y.com>');
      expect(mockDeleteContacts).toHaveBeenCalledWith(['t1']);
      expect(useContactsStore.getState().trustedSenderEmails).toEqual(['z@y.com']);
    });

    it('keeps a whole contact when its trust ends, and Undo files it back', async () => {
      useContactsStore.setState({ trustedSendersBookId: 'ab-ts', trustedSenderEmails: ['x@y.com', 'x@work.com', 'z@y.com'] });
      const emails = { e: { address: 'x@y.com' }, w: { address: 'x@work.com' } };
      mockGetContactsInBook.mockResolvedValue([
        card('t1', { emails, notes: { n: { note: 'met in Rome' } }, addressBookIds: { 'ab-ts': true } }),
        card('t2', { emails: { e: { address: 'x@y.com' } }, addressBookIds: { 'ab-ts': true, 'ab-2': true } }),
        card('t3', { emails: { e: { address: 'x@y.com' } }, addressBookIds: { 'ab-ts': true } }),
        card('t4', { emails: { e: { address: 'z@y.com' } }, addressBookIds: { 'ab-ts': true } }),
      ]);
      mockGetAddressBooks.mockResolvedValue([
        { id: 'ab-ts', name: 'Trusted Senders' }, { id: 'ab-2', name: 'Work' }, { id: 'ab-1', name: 'Contacts', isDefault: true },
      ]);
      mockUpdateContact.mockResolvedValue(undefined);
      mockDeleteContacts.mockResolvedValue(['t3']);

      const undo = await useContactsStore.getState().removeFromTrustedSendersBook('x@y.com');
      expect(mockUpdateContact.mock.calls).toEqual([
        ['t1', { addressBookIds: { 'ab-1': true } }],
        ['t2', { addressBookIds: { 'ab-2': true } }],
      ]);
      expect(mockDeleteContacts.mock.calls).toEqual([[['t3']]]);
      expect(useContactsStore.getState().trustedSenderEmails).toEqual(['z@y.com']);

      mockUpdateContact.mockClear();
      await undo();
      expect(mockUpdateContact.mock.calls).toEqual([
        ['t1', { addressBookIds: { 'ab-ts': true } }],
        ['t2', { addressBookIds: { 'ab-ts': true, 'ab-2': true } }],
      ]);
      expect(mockCreateContact).not.toHaveBeenCalled();
      expect(useContactsStore.getState().trustedSenderEmails.sort()).toEqual(['x@work.com', 'x@y.com', 'z@y.com']);
    });

    it('keeps trusted-sender-only cards out of All, Uncategorized, and Keyword views (#2108)', () => {
      const books = [
        { id: 'ab-main', name: 'Contacts' },
        { id: 'ab-ts', name: 'Trusted Senders' },
      ] as AddressBook[];
      const ids = trustedSenderBookIds(books, null);
      const regular = card('c1', { addressBookIds: { 'ab-main': true }, keywords: { Work: true } });
      const trustedOnly = card('t1', { addressBookIds: { 'ab-ts': true }, keywords: { Work: true } });
      const inBoth = card('b1', { addressBookIds: { 'ab-main': true, 'ab-ts': true } });
      expect(isTrustedSenderOnlyContact(trustedOnly, ids)).toBe(true);
      expect(isTrustedSenderOnlyContact(regular, ids)).toBe(false);
      expect(isTrustedSenderOnlyContact(inBoth, ids)).toBe(false);

      const state = {
        ...useContactsStore.getState(),
        addressBooks: books,
        trustedSendersBookId: 'ab-ts',
        contacts: [regular, trustedOnly, inBoth],
      };
      expect(selectVisibleContacts({ ...state, selectedCategory: { type: 'all' } }, '').map((c) => c.id)).toEqual(['c1', 'b1']);
      expect(selectVisibleContacts({ ...state, selectedCategory: { type: 'uncategorized' } }, '').map((c) => c.id)).toEqual(['b1']);
      expect(selectVisibleContacts({ ...state, selectedCategory: { type: 'keyword', keyword: 'Work' } }, '').map((c) => c.id)).toEqual(['c1']);
      expect(selectVisibleContacts({ ...state, selectedCategory: { type: 'addressBook', addressBookId: 'ab-ts' } }, '').map((c) => c.id)).toEqual(['t1', 'b1']);
    });
  });
});

describe('company directory (#1253)', () => {
  const mockListPrincipals = filesApi.listPrincipals as ReturnType<typeof vi.fn>;
  const principal = (id: string, name: string, email?: string) =>
    ({ id, type: 'individual' as const, name, email });

  it('lists the principals with an address', async () => {
    mockListPrincipals.mockResolvedValue({
      status: 'ok',
      principals: [principal('a', 'anna', 'anna@example.org'), principal('g', 'admins'), principal('b', 'bob', 'bob@example.org')],
    });
    await useContactsStore.getState().fetchDirectory();
    const s = useContactsStore.getState();
    expect(s.directoryStatus).toBe('ready');
    expect(s.directory.map((e) => e.email)).toEqual(['anna@example.org', 'bob@example.org']);
  });

  // Stalwart 1.0 answers forbidden while directory queries are off (its
  // default) and hands back the principals the user knows.
  it('keeps the known principals of a restricted listing and says why', async () => {
    mockListPrincipals.mockResolvedValue({
      status: 'restricted', directoryQueriesOff: true, principals: [principal('me', 'me', 'me@example.org')],
    });
    await useContactsStore.getState().fetchDirectory();
    const s = useContactsStore.getState();
    expect(s.directoryStatus).toBe('restricted');
    expect(s.directoryQueriesOff).toBe(true);
    expect(s.directory).toHaveLength(1);
  });

  it('looks up recipients in the loaded directory', async () => {
    mockListPrincipals.mockResolvedValue({
      status: 'ok', principals: [{ ...principal('a', 'anna', 'anna@example.org'), description: 'Anna Berg' }],
    });
    await useContactsStore.getState().fetchDirectory();
    expect(useContactsStore.getState().lookupDirectory('berg')).toEqual([{ name: 'Anna Berg', email: 'anna@example.org' }]);
    expect(useContactsStore.getState().lookupDirectory('zzz')).toEqual([]);
  });

  it('drops a listing that arrives after an account switch', async () => {
    let resolve: (v: unknown) => void = () => {};
    mockListPrincipals.mockReturnValue(new Promise((r) => { resolve = r; }));
    const load = useContactsStore.getState().fetchDirectory();
    useContactsStore.getState().reset();
    resolve({ status: 'ok', principals: [principal('a', 'anna', 'anna@example.org')] });
    await load;
    expect(useContactsStore.getState().directory).toEqual([]);
    expect(useContactsStore.getState().directoryStatus).toBe('idle');
  });
});

describe('an account switch while contacts load or save', () => {
  function deferred<T>() {
    let resolve: (v: T) => void = () => {};
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  }

  it('drops the previous account\'s cards that arrive after the switch', async () => {
    const old = deferred<ContactCard[]>();
    mockGetAllContacts.mockReturnValueOnce(old.promise);
    // The old account has its books, so its card load starts at once.
    useContactsStore.setState({ addressBooks: [{ id: 'ab-1', name: 'Personal' } as AddressBook] });
    const oldLoad = useContactsStore.getState().fetchContacts();

    useContactsStore.getState().reset();
    mockGetAllContacts.mockResolvedValueOnce([card('new-1')]);
    // Not handed the old account's load still in flight.
    await useContactsStore.getState().fetchContacts();
    expect(mockGetAllContacts).toHaveBeenCalledTimes(2);

    old.resolve([card('old-1')]);
    await oldLoad;
    expect(useContactsStore.getState().contacts.map((c) => c.id)).toEqual(['new-1']);
  });

  it('drops the previous account\'s address books', async () => {
    const old = deferred<AddressBook[]>();
    mockGetAllAddressBooks.mockReturnValueOnce(old.promise);
    const oldLoad = useContactsStore.getState().fetchAddressBooks();
    useContactsStore.getState().reset();
    old.resolve([{ id: 'ab-old', name: 'Old' } as AddressBook]);
    await oldLoad;
    expect(useContactsStore.getState().addressBooks).toEqual([]);
  });

  it('keeps a card created for the previous account out of the next one', async () => {
    const write = deferred<ContactCard>();
    mockCreateContact.mockReturnValueOnce(write.promise);
    const create = useContactsStore.getState().createContact({}, 'ab-1');
    useContactsStore.getState().reset();
    write.resolve(card('created-before'));
    await expect(create).rejects.toThrow(/account changed/);
    expect(useContactsStore.getState().contacts).toEqual([]);
  });

  it('stops an import at the switch instead of writing into the next account', async () => {
    const first = deferred<ContactCard>();
    mockCreateContact.mockReturnValueOnce(first.promise);
    const run = useContactsStore.getState().importContacts([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'ab-1');
    useContactsStore.getState().reset();
    first.resolve(card('imported-a'));
    await expect(run).rejects.toThrow(/account changed/);
    expect(mockCreateContact).toHaveBeenCalledTimes(1);
    expect(useContactsStore.getState().contacts).toEqual([]);
  });

  it.each([
    ['renaming', () => useContactsStore.getState().renameKeyword('Old', 'New')],
    ['deleting', () => useContactsStore.getState().removeKeyword('Old')],
  ])('stops %s a category at the switch', async (_label, change) => {
    useContactsStore.setState({
      contacts: [card('c1', { keywords: { Old: true } }), card('c2', { keywords: { Old: true } })],
    });
    const first = deferred<void>();
    mockUpdateContact.mockReturnValueOnce(first.promise);
    const run = change();
    useContactsStore.getState().reset();
    first.resolve();
    await expect(run).rejects.toThrow(/account changed/);
    expect(mockUpdateContact).toHaveBeenCalledTimes(1);
  });
});

describe('the category the list was left on', () => {
  const book = { type: 'addressBook', addressBookId: 'b' } as const;
  const signedIn = (activeAccountId: string, ...ids: string[]) =>
    useAccountStore.setState({ activeAccountId, accounts: ids.map((id) => ({ id })) as never });
  // As after a restart, with this in storage.
  const startWith = async (stored: string) => {
    useContactsStore.setState({ selectedCategory: { type: 'all' }, hydrated: false });
    vi.mocked(AsyncStorage.getItem).mockResolvedValue(stored);
    await useContactsStore.getState().hydrate();
    return useContactsStore.getState().selectedCategory;
  };
  const storedLast = () => vi.mocked(AsyncStorage.setItem).mock.calls
    .filter(([key]) => key === 'webmail:contacts:category:v1').at(-1)![1];

  afterEach(() => {
    vi.mocked(AsyncStorage.getItem).mockResolvedValue(null);
    useAccountStore.setState({ activeAccountId: null, accounts: [] });
  });

  it('comes back in the account it was picked in, not in another one', async () => {
    signedIn('a@x', 'a@x', 'b@x');
    useContactsStore.getState().setSelectedCategory(book);
    const stored = storedLast();

    expect(await startWith(stored)).toEqual(book);
    signedIn('b@x', 'a@x', 'b@x');
    expect(await startWith(stored)).toEqual({ type: 'all' });
  });

  it('is read as earlier builds stored it while there is one account', async () => {
    signedIn('a@x', 'a@x');
    expect(await startWith(JSON.stringify(book))).toEqual(book);
    signedIn('a@x', 'a@x', 'b@x');
    expect(await startWith(JSON.stringify(book))).toEqual({ type: 'all' });
  });
});

describe('persistence', () => {
  it('hands the storage the same slice while the cards are unchanged', () => {
    const partialize = useContactsStore.persist.getOptions().partialize!;
    useContactsStore.setState({ contacts: [card('c1', { media: { p: { kind: 'photo' } } } as never)] });

    const slice = partialize(useContactsStore.getState()) as { contacts: ContactCard[] };
    expect(slice.contacts[0]).not.toHaveProperty('media');
    expect(partialize({ ...useContactsStore.getState(), loading: true })).toBe(slice);
  });
});

describe('helpers', () => {
  it('cleanGroupMembers strips id, uid and urn:uuid variants', () => {
    const contacts = [
      card('c1', { uid: 'urn:uuid:u1' }),
      card('g1', { kind: 'group', members: { 'urn:uuid:u1': true, u1: true, c1: true, other: true } }),
    ];
    const cleaned = cleanGroupMembers(contacts, new Set(['c1']));
    expect(cleaned[1].members).toEqual({ other: true });
  });

  it('normalizeSuggestions collapses mailbox-shaped names (#672)', () => {
    expect(normalizeSuggestions([
      { name: 'Jane <j@x.com>', email: 'j@x.com' },
      { name: '', email: 'J@x.com' },
      { name: '', email: 'Ann <a@x.com>' },
      { name: 'Grp', email: '', group: { id: 'g', memberCount: 2 } },
    ])).toEqual([
      { name: 'Jane', email: 'j@x.com' },
      { name: 'Ann', email: 'a@x.com' },
      { name: 'Grp', email: '', group: { id: 'g', memberCount: 2 } },
    ]);
  });

  it('uncategorized means "no keywords"', () => {
    const state = {
      ...useContactsStore.getState(),
      contacts: [card('c1', { keywords: { A: true } }), card('c2'), card('g', { kind: 'group' })],
      selectedCategory: { type: 'uncategorized' as const },
    };
    expect(selectVisibleContacts(state, '').map((c) => c.id)).toEqual(['c2']);
  });

  it('matches a member key with a shared card by the id its own account gives it', () => {
    const shared = { id: 'acc-team:c9', originalId: 'c9', accountId: 'acc-team', isShared: true, addressBookIds: {} };
    expect(memberKeyMatchesContact('c9', shared)).toBe(true);
    expect(memberKeyMatchesContact('c8', shared)).toBe(false);
  });

  it('selectGroupMembers resolves shared cards by originalId', () => {
    const contacts = [
      card('acc-team:g1', { originalId: 'g1', accountId: 'acc-team', isShared: true, kind: 'group', members: { c9: true } }),
      card('acc-team:c9', { originalId: 'c9', accountId: 'acc-team', isShared: true }),
    ];
    expect(selectGroupMembers({ contacts }, 'acc-team:g1').map((c) => c.id)).toEqual(['acc-team:c9']);
  });
});

describe('sortContactsByName (#963)', () => {
  const person = (id: string, given: string, surname: string) =>
    card(id, { name: { components: [{ kind: 'given', value: given }, { kind: 'surname', value: surname }], isOrdered: true } });
  const contacts = [
    person('zoe', 'Zoe', 'Adams'),
    person('alice', 'Alice', 'Smith'),
    person('bob', 'bob', 'Smith'),
    card('acme', { organizations: { o1: { name: 'Acme Corp' } } }),
  ];

  it('orders by display name by default', () => {
    expect(sortContactsByName(contacts, false).map((c) => c.id)).toEqual(['acme', 'alice', 'bob', 'zoe']);
  });

  it('puts the surname first with byLastName, keeping families together', () => {
    expect(sortContactsByName(contacts, true).map((c) => c.id)).toEqual(['acme', 'zoe', 'alice', 'bob']);
  });

  it('does not reorder its input', () => {
    const input = [...contacts];
    sortContactsByName(input, true);
    expect(input.map((c) => c.id)).toEqual(['zoe', 'alice', 'bob', 'acme']);
  });

  it('compares case- and accent-insensitively, keeping ties in list order (PF10)', () => {
    const named = (id: string, full: string) => card(id, { name: { full } });
    const list = [named('z', 'Zed'), named('e2', 'emile'), named('e1', 'Émile'), named('a', 'Anna')];
    expect(sortContactsByName(list, false).map((c) => c.id)).toEqual(['a', 'e2', 'e1', 'z']);
  });
});

describe('selectCreateTargetBookId', () => {
  const books = [
    { id: 'personal', name: 'Personal', isDefault: true },
    { id: 'work', name: 'Work' },
    { id: 'acc-team:shared', name: 'Team', myRights: { mayWrite: false } },
  ] as AddressBook[];

  it('creates in the address book being viewed', () => {
    expect(selectCreateTargetBookId({ type: 'addressBook', addressBookId: 'work' }, books)).toBe('work');
  });

  it('leaves the default book to the form everywhere else', () => {
    expect(selectCreateTargetBookId({ type: 'all' }, books)).toBeUndefined();
    expect(selectCreateTargetBookId({ type: 'keyword', keyword: 'VIP' }, books)).toBeUndefined();
    expect(selectCreateTargetBookId({ type: 'group', groupId: 'g1' }, books)).toBeUndefined();
  });

  it('never targets a read-only or vanished book', () => {
    expect(selectCreateTargetBookId({ type: 'addressBook', addressBookId: 'acc-team:shared' }, books)).toBeUndefined();
    expect(selectCreateTargetBookId({ type: 'addressBook', addressBookId: 'gone' }, books)).toBeUndefined();
  });
});
