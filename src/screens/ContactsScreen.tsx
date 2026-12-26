import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  SectionList,
  Pressable,
  TextInput,
  ActivityIndicator,
  RefreshControl,
  Alert,
  Share,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { SafeAreaView, useHeaderBesideWindowControls } from '../lib/window-controls';
import { useNavigation } from '@react-navigation/native';
import { useBackWhileFocused } from '../lib/use-back-while-focused';
import { listBackStep } from '../lib/list-back';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import {
  Search, X, Trash2, Tag, FolderInput, Upload, Check, Filter, Mail, Users, UsersGroup,
  Download, Plus, UsersPlus, MoreVertical, Globe,
} from '../components/icons';
import { HeaderMenuButton, screenHeaderRow } from '../components/ScreenHeader';
import { ContactFiltersPanel } from '../components/contacts/ContactFiltersPanel';
import {
  countActiveFilters, EMPTY_CONTACT_FILTERS, matchesContactFilters, type ContactListFilters,
} from '../lib/contact-list-filters';
import type { RootStackParamList } from '../navigation/types';
import type { AddressBook, ContactCard } from '../api/types';
import {
  useContactsStore,
  isTrustedSenderOnlyContact,
  sortContactsByName,
  selectCreateTargetBookId,
  selectGroupMembers,
  selectUncategorized,
  trustedSenderBookIds,
  type ContactCategory,
} from '../stores/contacts-store';
import { getContactDisplayName, getContactSortName, isGroup, matchesContactSearch } from '../lib/contact-utils';
import { contactsToVCard } from '../lib/vcard';
import { inlineContactMediaForExport } from '../lib/contact-media';
import {
  ContactListRow,
  AddressBookPickerSheet,
  ContactImportSheet,
  TagAssignSheet,
} from '../components/contacts';
import Dialog from '../components/Dialog';
import ActionListSheet, { type ActionListItem } from '../components/contacts/ActionListSheet';
import { selectionRecipients } from '../lib/contact-bulk';
import { toast } from '../stores/toast-store';
import ContactsSidebarDrawer from '../components/contacts/ContactsSidebarDrawer';
import { SideDrawerPullArea, useSideDrawerPull } from '../components/SideDrawerModal';
import { DirectoryBrowser } from '../components/contacts/DirectoryBrowser';
import { supportsSharing } from '../api/files';
import { useEmailStore } from '../stores/email-store';
import { useSettingsStore } from '../stores/settings-store';
import { useLocaleStore, type TranslateFn } from '../stores/locale-store';
import { spacing, radius, typography, componentSizes, type ThemePalette } from '../theme/tokens';
import { useColors } from '../theme/colors';
import { useCollectionNames } from '../lib/use-collection-names';
import { OrgAnnouncementBanner } from '../components/OrgAnnouncementBanner';
import { OfflineBanner } from '../components/OfflineBanner';

type Nav = NativeStackNavigationProp<RootStackParamList>;

interface Section {
  title: string;
  data: ContactCard[];
}

/** Letter sections for contacts already in `sortContactsByName` order. */
function groupContacts(sorted: ContactCard[], byLastName: boolean): Section[] {
  const groups: Record<string, ContactCard[]> = {};
  for (const c of sorted) {
    // Sections follow the sort name, so with "sort by last name" Alice Smith
    // files under S.
    const name = getContactSortName(c, byLastName).trim();
    // Any letter (Ä, É, Ł, 王…) gets its own section like the webmail; only
    // digits and symbols fall into "#". Hermes supports Unicode property escapes.
    const first = Array.from(name)[0] || '#';
    const letter = first.toLocaleUpperCase();
    const key = /\p{L}/u.test(letter) ? letter : '#';
    if (!groups[key]) groups[key] = [];
    groups[key].push(c);
  }
  return Object.keys(groups)
    .sort((a, b) => {
      if (a === '#') return 1;
      if (b === '#') return -1;
      return a.localeCompare(b, undefined, { sensitivity: 'base' });
    })
    .map((title) => ({ title, data: groups[title] }));
}

function categoryTitle(
  category: ContactCategory,
  books: AddressBook[],
  groups: ContactCard[],
  t: TranslateFn,
  formatBookName: (book: AddressBook) => string,
): string {
  switch (category.type) {
    case 'all':
      return t('contacts.all_contacts', 'All Contacts');
    case 'addressBook': {
      const book = books.find((b) => b.id === category.addressBookId);
      return book ? formatBookName(book) : t('contacts.address_books.address_book', 'Address Book');
    }
    case 'group': {
      const g = groups.find((c) => c.id === category.groupId);
      return (g && getContactDisplayName(g)) || t('contacts.group', 'Group');
    }
    case 'keyword':
      return `#${category.keyword}`;
    case 'uncategorized':
      return t('contacts.no_category', 'No Category');
    default:
      return t('contacts.title', 'Contacts');
  }
}

interface ContactsScreenProps {
  /** Split view: open the contact in the detail pane instead of the stack. */
  onOpenContact?: (contact: ContactCard) => void;
  /** The contact open in the detail pane. */
  activeContactId?: string | null;
}

export default function ContactsScreen({ onOpenContact, activeContactId = null }: ContactsScreenProps = {}) {
  const besideControls = useHeaderBesideWindowControls();
  const c = useColors();
  const collectionNames = useCollectionNames();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const navigation = useNavigation<Nav>();
  const t = useLocaleStore((s) => s.t);
  const contacts = useContactsStore((s) => s.contacts);
  const addressBooks = useContactsStore((s) => s.addressBooks);
  const trustedSendersBookId = useContactsStore((s) => s.trustedSendersBookId);
  const loading = useContactsStore((s) => s.loading);
  const error = useContactsStore((s) => s.error);
  const selectedCategory = useContactsStore((s) => s.selectedCategory);
  const hydrated = useContactsStore((s) => s.hydrated);
  const fetchAddressBooks = useContactsStore((s) => s.fetchAddressBooks);
  const fetchContacts = useContactsStore((s) => s.fetchContacts);
  const fetchContactsIfStale = useContactsStore((s) => s.fetchContactsIfStale);
  const hydrate = useContactsStore((s) => s.hydrate);
  const bulkDelete = useContactsStore((s) => s.bulkDelete);
  const moveContactsToAddressBook = useContactsStore((s) => s.moveContactsToAddressBook);
  const addContactsToGroup = useContactsStore((s) => s.addContactsToGroup);
  const addKeywordToContacts = useContactsStore((s) => s.addKeywordToContacts);
  const setSelectedCategory = useContactsStore((s) => s.setSelectedCategory);
  const getDefaultAddressBookId = useContactsStore((s) => s.getDefaultAddressBookId);
  const groupByLetter = useSettingsStore((s) => s.groupContactsByLetter);
  const sortByLastName = useSettingsStore((s) => s.sortContactsByLastName);
  const sharedCollectionDefaults = useSettingsStore((s) => s.sharedCollectionDefaults);

  const [searchQuery, setSearchQuery] = React.useState('');
  const [filtersOpen, setFiltersOpen] = React.useState(false);
  const [filters, setFilters] = React.useState<ContactListFilters>(EMPTY_CONTACT_FILTERS);
  const activeFilterCount = countActiveFilters(filters);
  // The company directory shows in place of the list (#1253). Not a stored
  // category: it is the server's list, not the user's contacts.
  const [showDirectory, setShowDirectory] = React.useState(false);
  // A pick in the drawer, also of the category it had, shows that list.
  React.useEffect(() => setShowDirectory(false), [selectedCategory]);
  // Users and admins can turn the Directory entry off (#1457).
  const showContactsDirectory = useSettingsStore((s) => s.showContactsDirectory);
  const directoryAvailable = supportsSharing() && showContactsDirectory;
  const [searchActive, setSearchActive] = React.useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = React.useState(false);
  const insets = useSafeAreaInsets();
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const drawerPull = useSideDrawerPull({ onOpen: () => setDrawerOpen(true), onClose: () => setDrawerOpen(false) });
  const [selection, setSelection] = React.useState<Set<string>>(new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = React.useState(false);
  const [groupSheetOpen, setGroupSheetOpen] = React.useState(false);
  const [bulkMoreOpen, setBulkMoreOpen] = React.useState(false);
  const [moveSheetOpen, setMoveSheetOpen] = React.useState(false);
  const [tagSheetOpen, setTagSheetOpen] = React.useState(false);
  const [importOpen, setImportOpen] = React.useState(false);
  const [importTargetOpen, setImportTargetOpen] = React.useState(false);
  const [importTargetBookId, setImportTargetBookId] = React.useState<string | null>(null);

  // Contact and address book ids repeat across accounts, so what was ticked
  // or opened in one account must not carry over to the next. The mail store
  // follows a switch at once, before the new session is loaded.
  const mailAccountId = useEmailStore((s) => s.activeAccountId);
  React.useEffect(() => {
    setSelection(new Set());
    setConfirmBulkDelete(false);
    setGroupSheetOpen(false);
    setBulkMoreOpen(false);
    setMoveSheetOpen(false);
    setTagSheetOpen(false);
    setImportOpen(false);
    setImportTargetOpen(false);
  }, [mailAccountId]);

  React.useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // The cards loaded at startup and follow live changes; only download them
  // again when that copy is stale. Pull to refresh still forces a reload.
  React.useEffect(() => {
    void fetchAddressBooks();
    void fetchContactsIfStale();
  }, [fetchAddressBooks, fetchContactsIfStale]);

  const groups = React.useMemo(() => contacts.filter(isGroup), [contacts]);
  const individuals = React.useMemo(() => contacts.filter((c) => !isGroup(c)), [contacts]);
  const trustedBookIds = React.useMemo(
    () => trustedSenderBookIds(addressBooks, trustedSendersBookId),
    [addressBooks, trustedSendersBookId],
  );
  const regularIndividuals = React.useMemo(
    () => individuals.filter((c) => !isTrustedSenderOnlyContact(c, trustedBookIds)),
    [individuals, trustedBookIds],
  );

  const categoryContacts = React.useMemo(() => {
    let filtered: ContactCard[];
    switch (selectedCategory.type) {
      case 'all':
        filtered = regularIndividuals;
        break;
      case 'addressBook':
        filtered = individuals.filter((c) => c.addressBookIds?.[selectedCategory.addressBookId]);
        break;
      case 'group':
        filtered = selectGroupMembers(
          { contacts } as Parameters<typeof selectGroupMembers>[0],
          selectedCategory.groupId,
        ).filter((c) => !isGroup(c));
        break;
      case 'keyword':
        filtered = regularIndividuals.filter((c) => c.keywords?.[selectedCategory.keyword]);
        break;
      case 'uncategorized':
        // "No category" = contacts without a keyword, like the webmail.
        filtered = selectUncategorized(regularIndividuals);
        break;
      default:
        filtered = regularIndividuals;
    }
    return filtered;
  }, [contacts, individuals, regularIndividuals, selectedCategory]);

  // Sort once per list or order change; search only filters the sorted list,
  // so typing never re-sorts the address book (PF10).
  const sorted = React.useMemo(
    () => sortContactsByName(categoryContacts, sortByLastName),
    [categoryContacts, sortByLastName],
  );

  const visible = React.useMemo(() => {
    const filtered = activeFilterCount > 0 ? sorted.filter((c) => matchesContactFilters(c, filters)) : sorted;
    if (!searchQuery) return filtered;
    return filtered.filter((c) => matchesContactSearch(c, searchQuery));
  }, [sorted, searchQuery, filters, activeFilterCount]);

  const sections = React.useMemo<Section[]>(() => {
    if (groupByLetter) return groupContacts(visible, sortByLastName);
    // Flat list - single unnamed section keeps SectionList rendering simple.
    return [{ title: '', data: visible }];
  }, [visible, groupByLetter, sortByLastName]);

  const selectionMode = selection.size > 0;
  const toggleSelect = (id: string) => {
    setSelection((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRowPress = (c: ContactCard) => {
    if (selectionMode) {
      toggleSelect(c.id);
      return;
    }
    if (onOpenContact) {
      onOpenContact(c);
    } else if (isGroup(c)) {
      navigation.navigate('GroupDetail', { groupId: c.id });
    } else {
      navigation.navigate('ContactDetail', { contactId: c.id });
    }
  };

  const handleLongPress = (c: ContactCard) => {
    toggleSelect(c.id);
  };

  const clearSelection = () => setSelection(new Set());

  // Back leaves selection mode, then the search, before it leaves the tab.
  const backStep = listBackStep({ selecting: selectionMode, searching: searchActive || searchQuery.length > 0 });
  useBackWhileFocused(backStep !== 'leave', () => {
    if (backStep === 'clear-selection') {
      clearSelection();
    } else {
      setSearchQuery('');
      setSearchActive(false);
    }
  });

  const doBulkDelete = async () => {
    const ids = Array.from(selection);
    setConfirmBulkDelete(false);
    clearSelection();
    await bulkDelete(ids);
  };

  const selectAllVisible = () => {
    setSelection((prev) => {
      const allSelected = visible.length > 0 && visible.every((c) => prev.has(c.id));
      return allSelected ? new Set() : new Set(visible.map((c) => c.id));
    });
  };

  // Downloading photos stored as blobs (Stalwart 1.0) into the file takes a
  // moment; a second tap meanwhile would start the whole export again.
  const exportingRef = React.useRef(false);
  const exportSelected = async () => {
    const selected = contacts.filter((c) => selection.has(c.id));
    if (selected.length === 0 || exportingRef.current) return;
    exportingRef.current = true;
    try {
      await shareVCard(contactsToVCard(await inlineContactMediaForExport(selected)));
    } finally {
      exportingRef.current = false;
    }
  };

  const shareVCard = async (vcf: string) => {
    try {
      const filename = `contacts-${new Date().toISOString().slice(0, 10)}.vcf`;
      const path = `${FileSystem.cacheDirectory}${filename}`;
      await FileSystem.writeAsStringAsync(path, vcf);
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(path, {
          mimeType: 'text/vcard',
          UTI: 'public.vcard',
          dialogTitle: t('contacts.export.title', 'Export Contacts'),
        });
      } else {
        await Share.share({ message: vcf });
      }
    } catch (err) {
      Alert.alert(t('contacts.export.failed', 'Export failed'), err instanceof Error ? err.message : t('identities.validation_errors.unknown_error', 'Unknown error'));
    }
  };

  // A new contact or group lands in the address book being viewed, not the
  // default one.
  const createBookId = React.useMemo(
    () => selectCreateTargetBookId(selectedCategory, addressBooks),
    [selectedCategory, addressBooks],
  );

  const openNewMenu = () => {
    Alert.alert(t('common.create', 'Create'), undefined, [
      {
        text: t('contacts.create_new', 'New Contact'),
        onPress: () => navigation.navigate('ContactForm', { addressBookId: createBookId }),
      },
      {
        text: t('contacts.groups.create', 'New Group'),
        onPress: () => navigation.navigate('ContactForm', { asGroup: true, addressBookId: createBookId }),
      },
      { text: t('common.cancel', 'Cancel'), style: 'cancel' },
    ]);
  };

  // Default target for moves/imports: the currently-viewed address book, else
  // the account's default book.
  const defaultBookId = React.useMemo(() => {
    if (selectedCategory.type === 'addressBook') return selectedCategory.addressBookId;
    return getDefaultAddressBookId();
  }, [selectedCategory, addressBooks, sharedCollectionDefaults, getDefaultAddressBookId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleBulkMove = async (bookId: string) => {
    const ids = Array.from(selection);
    setMoveSheetOpen(false);
    clearSelection();
    try {
      await moveContactsToAddressBook(ids, bookId);
    } catch (err) {
      Alert.alert(t('contacts.address_books.move_failed', 'Failed to move contact'), err instanceof Error ? err.message : t('identities.validation_errors.unknown_error', 'Unknown error'));
    }
  };

  // One new message to everyone ticked.
  const handleBulkCompose = () => {
    const recipients = selectionRecipients(contacts.filter((c) => selection.has(c.id)));
    if (recipients.length === 0) {
      toast.error(t('ux_p3_pim_pc.no_addresses', 'None of the selected contacts has an email address.'));
      return;
    }
    clearSelection();
    navigation.navigate('Compose', { prefillTo: recipients });
  };

  // Ticked contacts into a group; without one, a new group made of them.
  const createGroupFromSelection = () => {
    const ids = Array.from(selection).filter((id) => !groups.some((g) => g.id === id));
    setGroupSheetOpen(false);
    clearSelection();
    navigation.navigate('ContactForm', { asGroup: true, memberIds: ids });
  };
  const handleBulkAddToGroup = () => {
    if (groups.length === 0) createGroupFromSelection();
    else setGroupSheetOpen(true);
  };
  const handleBulkGroupPick = async (groupId: string) => {
    const ids = Array.from(selection).filter((id) => id !== groupId && !groups.some((g) => g.id === id));
    setGroupSheetOpen(false);
    clearSelection();
    try {
      await addContactsToGroup(groupId, ids);
    } catch (err) {
      Alert.alert(t('contacts.detail.add_to_group_failed', 'Add to group failed'), err instanceof Error ? err.message : t('identities.validation_errors.unknown_error', 'Unknown error'));
    }
  };

  const handleBulkTag = async (keyword: string) => {
    const ids = Array.from(selection);
    setTagSheetOpen(false);
    clearSelection();
    try {
      await addKeywordToContacts(ids, keyword);
    } catch (err) {
      Alert.alert(t('contacts.bulk.tag_failed', 'Tagging failed'), err instanceof Error ? err.message : t('identities.validation_errors.unknown_error', 'Unknown error'));
    }
  };

  const openImport = () => {
    setImportTargetBookId(defaultBookId);
    setImportOpen(true);
  };

  const importTargetName = React.useMemo(() => {
    const book = addressBooks.find((b) => b.id === importTargetBookId);
    return book ? collectionNames.addressBook(book) : undefined;
  }, [addressBooks, importTargetBookId, collectionNames]);

  const title = showDirectory
    ? t('contacts.directory.title', 'Directory')
    : categoryTitle(selectedCategory, addressBooks, groups, t, (book) => collectionNames.addressBook(book));

  const allSelected = visible.length > 0 && visible.every((c) => selection.has(c.id));
  const showSubheader = showDirectory || selectedCategory.type !== 'all';

  const screen = (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <ContactsSidebarDrawer visible={drawerOpen} pull={drawerPull} onClose={() => setDrawerOpen(false)} />

      <View style={besideControls(styles.header)}>
        <HeaderMenuButton
          onPress={() => setDrawerOpen(true)}
          hitSlop={8}
          accessibilityLabel={t('contacts.open_categories', 'Open categories')}
        />
        {selectionMode && (
          <Pressable
            onPress={selectAllVisible}
            style={styles.selectAllBtn}
            hitSlop={8}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: allSelected }}
            accessibilityLabel={t('contacts.bulk.select_all', 'Select all')}
          >
            <View style={[styles.selectAllBox, allSelected && styles.selectAllBoxChecked]}>
              {allSelected && <Check size={13} color={c.primaryForeground} />}
            </View>
          </Pressable>
        )}
        <View style={styles.searchPill}>
          <Search size={18} color={c.textMuted} />
          <TextInput
            accessibilityLabel={t('contacts.search_placeholder', 'Search contacts...')}
            style={styles.searchInput}
            placeholder={t('contacts.search_placeholder', 'Search contacts...')}
            placeholderTextColor={c.textMuted}
            value={searchQuery}
            onChangeText={setSearchQuery}
            onFocus={() => setSearchActive(true)}
            onBlur={() => setSearchActive(false)}
          />
          {searchQuery.length > 0 && (
            <Pressable
              onPress={() => setSearchQuery('')}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('contacts.clear_search', 'Clear search')}
            >
              <X size={16} color={c.textMuted} />
            </Pressable>
          )}
          <Pressable
            onPress={() => setFiltersOpen((v) => !v)}
            hitSlop={14}
            accessibilityRole="button"
            accessibilityLabel={t('contacts.filters.toggle', 'Filters')}
            accessibilityState={{ expanded: filtersOpen }}
          >
            <Filter size={16} color={activeFilterCount > 0 || filtersOpen ? c.primary : c.textMuted} />
          </Pressable>
        </View>
        <Pressable
          onPress={() => setHeaderMenuOpen(true)}
          style={styles.headerIconBtn}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('contacts.detail.more_actions', 'More actions')}
        >
          <MoreVertical size={20} color={c.text} />
        </Pressable>
      </View>
      <OfflineBanner />
      <OrgAnnouncementBanner />

      {filtersOpen && (
        <ContactFiltersPanel filters={filters} onChange={setFilters} onClose={() => setFiltersOpen(false)} />
      )}

      {showSubheader && (
        <View style={styles.subheader}>
          <Text style={styles.subheaderTitle} numberOfLines={1}>{title}</Text>
          <Pressable
            onPress={() => {
              setShowDirectory(false);
              setSelectedCategory({ type: 'all' });
            }}
            hitSlop={8}
            style={styles.subheaderClear}
            accessibilityRole="button"
            accessibilityLabel={t('common.close', 'Close')}
          >
            <X size={16} color={c.textMuted} />
          </Pressable>
        </View>
      )}

      {error && (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      )}

      {showDirectory && directoryAvailable && !selectionMode ? <DirectoryBrowser query={searchQuery} /> : <SectionList
        sections={sections}
        keyboardShouldPersistTaps="handled"
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <ContactListRow
            contact={item}
            onPress={() => handleRowPress(item)}
            onLongPress={() => handleLongPress(item)}
            onToggleSelect={() => toggleSelect(item.id)}
            selected={selection.has(item.id)}
            active={item.id === activeContactId}
            selectionMode={selectionMode}
          />
        )}
        renderSectionHeader={({ section }) =>
          section.title ? (
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionHeaderText}>{section.title}</Text>
            </View>
          ) : null
        }
        ItemSeparatorComponent={() => <View style={styles.separator} />}
        stickySectionHeadersEnabled
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={loading && hydrated}
            onRefresh={() => {
              void fetchContacts();
              void fetchAddressBooks();
            }}
            tintColor={c.primary}
          />
        }
        ListEmptyComponent={
          loading ? (
            <View style={styles.emptyState}>
              <ActivityIndicator color={c.primary} />
            </View>
          ) : (
            <View style={styles.emptyState}>
              <Users size={48} color={c.surfaceActive} />
              <Text style={styles.emptyTitle}>
                {searchQuery
                  ? t('contacts.empty_search', 'No contacts match your search')
                  : t('contacts.empty_state_title', 'No contacts yet')}
              </Text>
              <Text style={styles.emptySubtitle}>
                {searchQuery
                  ? t('contacts.empty_search_hint', 'Try a different search term')
                  : t('contacts.empty_state_hint_mobile', 'Tap + to add one')}
              </Text>
            </View>
          )
        }
      />}

      {!selectionMode && (
        <Pressable
          onPress={() => navigation.navigate('ContactForm', { addressBookId: createBookId })}
          onLongPress={openNewMenu}
          style={({ pressed }) => [
            styles.fab,
            { right: spacing.lg + insets.right },
            pressed && styles.fabPressed,
          ]}
          accessibilityRole="button"
          accessibilityLabel={t('contacts.create_new', 'New Contact')}
          accessibilityHint={t('contacts.create_hint_mobile', 'Long-press to create a group instead')}
        >
          <Plus size={24} color={c.primaryForeground} />
        </Pressable>
      )}

      {selectionMode && (
        <View style={styles.selectionBar}>
          <Pressable
            onPress={clearSelection}
            style={styles.selectionClearBtn}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('contacts.bulk.clear', 'Clear selection')}
          >
            <X size={20} color={c.text} />
          </Pressable>
          <Text style={styles.selectionCount} numberOfLines={1}>
            {t('contacts.bulk.selected', '{count, plural, one {1 selected} other {# selected}}', { count: selection.size })}
          </Text>
          <Pressable
            onPress={handleBulkCompose}
            style={({ pressed }) => [styles.selectionPrimaryBtn, pressed && styles.fabPressed]}
            accessibilityRole="button"
          >
            <Mail size={16} color={c.primaryForeground} />
            <Text style={styles.selectionPrimaryText}>
              {t('contacts.context_menu.send_email', 'Send email')}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setBulkMoreOpen(true)}
            style={styles.headerIconBtn}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('contacts.detail.more_actions', 'More actions')}
          >
            <MoreVertical size={20} color={c.text} />
          </Pressable>
        </View>
      )}

      <Dialog
        visible={confirmBulkDelete}
        title={t('contacts.bulk.delete_confirm_title', 'Delete contacts')}
        message={t(
          'contacts.bulk.delete_confirm_mobile',
          '{count, plural, one {Delete # contact? This cannot be undone.} other {Delete # contacts? This cannot be undone.}}',
          { count: selection.size },
        )}
        variant="destructive"
        confirmText={t('contacts.bulk.delete', 'Delete')}
        onConfirm={doBulkDelete}
        onCancel={() => setConfirmBulkDelete(false)}
      />

      <AddressBookPickerSheet
        visible={moveSheetOpen}
        onClose={() => setMoveSheetOpen(false)}
        onPick={(id) => { void handleBulkMove(id); }}
      />

      <TagAssignSheet
        visible={tagSheetOpen}
        onClose={() => setTagSheetOpen(false)}
        onPick={(kw) => { void handleBulkTag(kw); }}
      />

      <ContactImportSheet
        visible={importOpen}
        onClose={() => setImportOpen(false)}
        targetBookId={importTargetBookId}
        targetBookName={importTargetName}
        onChangeTarget={addressBooks.length > 1 ? () => setImportTargetOpen(true) : undefined}
        onImported={() => { void fetchContacts(); }}
      >
        <AddressBookPickerSheet
          visible={importTargetOpen}
          onClose={() => setImportTargetOpen(false)}
          currentBookId={importTargetBookId}
          title={t('contacts.import.into_address_book', 'Import into address book')}
          onPick={(id) => { setImportTargetBookId(id); setImportTargetOpen(false); }}
        />
      </ContactImportSheet>

      <ActionListSheet
        visible={groupSheetOpen}
        onClose={() => setGroupSheetOpen(false)}
        title={t('contacts.bulk.add_to_group', 'Add to group')}
        items={[
          ...groups.map((g): ActionListItem => ({
            key: g.id,
            icon: <UsersGroup size={16} color={c.textSecondary} />,
            label: getContactDisplayName(g) || t('contacts.group', 'Group'),
            onPress: () => { void handleBulkGroupPick(g.id); },
          })),
          {
            key: 'new-group',
            icon: <UsersPlus size={16} color={c.primary} />,
            label: t('contacts.groups.create_ellipsis', 'New group…'),
            onPress: createGroupFromSelection,
            primary: true,
          },
        ]}
      />

      <ActionListSheet
        visible={headerMenuOpen}
        onClose={() => setHeaderMenuOpen(false)}
        title={t('contacts.title', 'Contacts')}
        items={[
          {
            key: 'import',
            icon: <Upload size={16} color={c.textSecondary} />,
            label: t('contacts.import_vcard', 'Import vCard'),
            onPress: openImport,
          },
          {
            key: 'new-group',
            icon: <UsersPlus size={16} color={c.textSecondary} />,
            label: t('contacts.groups.create', 'New Group'),
            onPress: () => navigation.navigate('ContactForm', { asGroup: true, addressBookId: createBookId }),
          },
          ...(directoryAvailable ? [{
            key: 'directory',
            icon: <Globe size={16} color={c.textSecondary} />,
            label: t('contacts.directory.title', 'Directory'),
            onPress: () => setShowDirectory((v) => !v),
          }] : []),
          ...(visible.length > 0 ? [{
            key: 'select-all',
            icon: <Check size={16} color={c.textSecondary} />,
            label: t('contacts.bulk.select_all', 'Select all'),
            onPress: selectAllVisible,
          }] : []),
        ]}
      />

      <ActionListSheet
        visible={bulkMoreOpen}
        onClose={() => setBulkMoreOpen(false)}
        title={t('contacts.bulk.selected', '{count, plural, one {1 selected} other {# selected}}', { count: selection.size })}
        items={[
          {
            key: 'add-to-group',
            icon: <UsersPlus size={16} color={c.textSecondary} />,
            label: t('contacts.bulk.add_to_group', 'Add to group'),
            onPress: handleBulkAddToGroup,
          },
          {
            key: 'select-all',
            icon: <Check size={16} color={c.textSecondary} />,
            label: t('contacts.bulk.select_all', 'Select all'),
            onPress: selectAllVisible,
          },
          {
            key: 'export',
            icon: <Download size={16} color={c.textSecondary} />,
            label: t('contacts.bulk.export', 'Export'),
            onPress: () => { void exportSelected(); },
          },
          ...(addressBooks.length > 0 ? [{
            key: 'move',
            icon: <FolderInput size={16} color={c.textSecondary} />,
            label: t('contacts.bulk.move_to_address_book', 'Move to address book'),
            onPress: () => setMoveSheetOpen(true),
          }] : []),
          {
            key: 'tag',
            icon: <Tag size={16} color={c.textSecondary} />,
            label: t('contacts.bulk.add_tag', 'Add tag'),
            onPress: () => setTagSheetOpen(true),
          },
          {
            key: 'delete',
            icon: <Trash2 size={16} color={c.error} />,
            label: t('contacts.bulk.delete', 'Delete'),
            onPress: () => setConfirmBulkDelete(true),
            destructive: true,
          },
        ]}
      />
    </SafeAreaView>
  );
  return <SideDrawerPullArea pull={drawerPull}>{screen}</SideDrawerPullArea>;
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  container: { flex: 1, backgroundColor: c.background },
  listContent: { paddingBottom: 80 },

  header: {
    ...screenHeaderRow,
    gap: spacing.xs,
  },
  headerIconBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
  },
  selectAllBtn: {
    width: 32,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selectAllBox: {
    width: 20,
    height: 20,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: c.border,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.background,
  },
  selectAllBoxChecked: {
    backgroundColor: c.primary,
    borderColor: c.primary,
  },
  searchPill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    height: 40,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
    paddingHorizontal: spacing.md,
    gap: spacing.sm,
  },
  searchInput: { flex: 1, ...typography.body, color: c.text, paddingVertical: 0 },
  subheader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: c.borderLight,
  },
  subheaderTitle: { ...typography.captionMedium, color: c.textSecondary, flex: 1 },
  subheaderClear: { padding: 4 },
  fab: {
    position: 'absolute',
    right: spacing.lg,
    bottom: spacing.lg,
    width: componentSizes.fab,
    height: componentSizes.fab,
    borderRadius: radius.full,
    backgroundColor: c.primary,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 6,
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 },
  },
  fabPressed: { opacity: 0.85 },
  selectionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: c.border,
    backgroundColor: c.background,
  },
  selectionClearBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selectionCount: {
    ...typography.bodyMedium,
    color: c.text,
    flex: 1,
  },
  selectionPrimaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    height: 38,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    backgroundColor: c.primary,
  },
  selectionPrimaryText: {
    ...typography.bodyMedium,
    color: c.primaryForeground,
  },

  sectionHeader: {
    backgroundColor: c.background,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: c.borderLight,
  },
  sectionHeaderText: { ...typography.captionMedium, color: c.mutedForeground },

  separator: { height: 1, backgroundColor: c.borderLight, marginLeft: 68 },

  errorBanner: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: c.errorBg,
    borderWidth: 1,
    borderColor: c.errorBorder,
  },
  errorText: { ...typography.caption, color: c.error },

  emptyState: {
    alignItems: 'center',
    paddingVertical: spacing.xxxl * 2,
    gap: spacing.sm,
  },
  emptyTitle: { ...typography.bodyMedium, color: c.textSecondary },
  emptySubtitle: { ...typography.caption, color: c.textMuted },
  });
}
