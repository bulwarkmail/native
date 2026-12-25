import type {
  ContactCard,
  ContactMedia,
  AnniversaryDate,
  NameComponent,
  PartialDate,
  Timestamp,
} from '../api/types';
import { getEmailInitials } from './avatar-utils';

export function getContactDisplayName(contact: ContactCard): string {
  if (contact.name) {
    // given + surname only, like the webmail: keeps sort order, dedupe keys
    // and initials identical across clients (the middle name is shown by the
    // detail screen, not by the list).
    if (contact.name.components && contact.name.components.length > 0) {
      const given = contact.name.components.find((c) => c.kind === 'given')?.value || '';
      const surname = contact.name.components.find((c) => c.kind === 'surname')?.value || '';
      const full = [given, surname].filter(Boolean).join(' ');
      if (full) return full;
    }
    if (contact.name.full) return contact.name.full;
  }
  if (contact.nicknames) {
    const nick = Object.values(contact.nicknames)[0];
    if (nick?.name) return nick.name;
  }
  if (contact.organizations) {
    const org = Object.values(contact.organizations)[0];
    if (org?.name) return org.name;
  }
  if (contact.emails) {
    const email = Object.values(contact.emails)[0];
    if (email?.address) return email.address;
  }
  return '';
}

/**
 * The name of a duplicated contact: `label` marks the copy ("Smith (Copy)")
 * in the part the lists read, the surname or else the given name, and in the
 * display name. `displayName` is what an unnamed card is shown as.
 */
export function copiedContactName(
  name: ContactCard['name'],
  displayName: string,
  label: (name: string) => string,
): NonNullable<ContactCard['name']> {
  const full = label(name?.full || displayName);
  const components = name?.components;
  const shown = components?.find((c) => c.kind === 'surname' && c.value) ?? components?.find((c) => c.kind === 'given' && c.value);
  if (!shown) return { ...name, full };
  return { ...name, components: components!.map((c) => (c === shown ? { ...c, value: label(c.value) } : c)), full };
}

// Name used to order (and letter-group) the contact list. With `byLastName`
// the surname leads ("Smith, Alice") so family members sit together (#963).
// Contacts without a structured surname fall back to the last word of
// `name.full`; everything else (nickname, org, email) keeps the display name.
// Same rules as the webmail's getContactSortName.
export function getContactSortName(contact: ContactCard, byLastName: boolean): string {
  const display = getContactDisplayName(contact);
  if (!byLastName) return display;
  const components = contact.name?.components;
  if (components && components.length > 0) {
    const pick = (...kinds: string[]) =>
      components.filter((c) => kinds.includes(c.kind) && c.value).map((c) => c.value).join(' ');
    const surname = pick('surname', 'surname2');
    if (surname) {
      const rest = pick('given', 'given2', 'middle', 'additional');
      return rest ? `${surname}, ${rest}` : surname;
    }
  }
  const full = contact.name?.full;
  if (full && display === full) {
    const words = full.trim().split(/\s+/);
    if (words.length > 1) {
      const last = words[words.length - 1];
      return `${last}, ${words.slice(0, -1).join(' ')}`;
    }
  }
  return display;
}

export function getContactPrimaryEmail(contact: ContactCard): string {
  if (!contact.emails) return '';
  const entries = Object.values(contact.emails);
  const preferred = entries.find((e) => e.pref === 1);
  return (preferred || entries[0])?.address || '';
}

export function getContactPrimaryPhone(contact: ContactCard): string {
  if (!contact.phones) return '';
  const entries = Object.values(contact.phones);
  const preferred = entries.find((p) => p.pref === 1);
  return (preferred || entries[0])?.number || '';
}

export function getPrimaryOrg(contact: ContactCard): string {
  if (!contact.organizations) return '';
  const org = Object.values(contact.organizations)[0];
  return org?.name || '';
}

export function getPrimaryTitle(contact: ContactCard): string {
  if (!contact.titles) return '';
  const title = Object.values(contact.titles)[0];
  return title?.name || '';
}

/**
 * `name.full` derived from the name components in display order (prefix,
 * given, middle, surname, suffix), as the webmail's form writes it. Every
 * write should carry `full`: the vCard FN is built from it, FN is mandatory
 * (RFC 6350 §6.2.1), and strict CardDAV clients such as Apple Contacts drop
 * cards without it (#430).
 */
export function deriveFullName(components: readonly NameComponent[] | undefined): string {
  const find = (...kinds: string[]) =>
    components?.find((c) => kinds.includes(c.kind))?.value?.trim() || '';
  return [
    find('title', 'prefix'),
    find('given'),
    find('given2', 'additional', 'middle'),
    find('surname'),
    find('generation', 'suffix'),
  ].filter(Boolean).join(' ');
}

/**
 * The card's `name.full` when it is a display name of its own. Empty when it
 * only repeats what `deriveFullName` (or, on an organization card, the
 * organization name) gives, so an edit form re-derives it from the edited
 * fields on save instead of writing back a stale copy (#430).
 */
export function getCustomFullName(contact: ContactCard, orgName?: string): string {
  const full = contact.name?.full?.trim() || '';
  if (!full) return '';
  if (full === deriveFullName(contact.name?.components)) return '';
  if (orgName && full === orgName.trim()) return '';
  return full;
}

/** The webmail's avatar initials for the contact's name, else its first address. */
export function getContactInitials(contact: ContactCard): string {
  const email = Object.values(contact.emails ?? {})[0]?.address;
  return getEmailInitials(getContactDisplayName(contact).trim(), email);
}

// Some JMAP servers (notably Stalwart, see webmail #307) emit photo data URIs
// without a mediatype, like `data:base64,...` or `data:;base64,...`. Per
// RFC 2397 the missing/empty mediatype defaults to `text/plain`, so RN's
// Image cannot decode the bytes. Rewrite to include a mediatype.
export function normalizeContactPhotoUri(uri: string, mediaType?: string): string {
  const mime = mediaType && mediaType.includes('/') ? mediaType : 'image/jpeg';
  if (uri.startsWith('data:base64,')) {
    return `data:${mime};base64,${uri.slice('data:base64,'.length)}`;
  }
  if (uri.startsWith('data:;base64,')) {
    return `data:${mime};base64,${uri.slice('data:;base64,'.length)}`;
  }
  return uri;
}

/**
 * A contact photo as something to show: a URI (https, or a data: URI with its
 * media type fixed), or a blob that still has to be downloaded from the
 * card's account. Stalwart 1.0 returns every embedded photo as a blob, 0.16
 * as a data: URI.
 */
export type ContactPhotoRef =
  | { uri: string }
  | { blobId: string; mediaType?: string; accountId?: string };

/**
 * The card's photo entry and its key: the `media` entry of kind photo with
 * the lowest `pref` (RFC 9553: unset counts as least preferred), the first
 * one on a tie.
 */
export function findContactPhotoEntry(
  contact: Pick<ContactCard, 'media'>,
): [string, ContactMedia] | undefined {
  let found: [string, ContactMedia] | undefined;
  for (const [key, media] of Object.entries(contact.media ?? {})) {
    if (media?.kind !== 'photo' || !(media.uri || media.blobId)) continue;
    if (!found || (media.pref ?? Infinity) < (found[1].pref ?? Infinity)) found = [key, media];
  }
  return found;
}

export function getContactPhotoRef(contact: ContactCard): ContactPhotoRef | undefined {
  const media = findContactPhotoEntry(contact)?.[1];
  if (media?.uri) return { uri: normalizeContactPhotoUri(media.uri, media.mediaType) };
  if (media?.blobId) {
    return {
      blobId: media.blobId,
      ...(media.mediaType ? { mediaType: media.mediaType } : {}),
      // Cards of a shared address book keep their blobs in the owner's account.
      ...(contact.isShared && contact.accountId ? { accountId: contact.accountId } : {}),
    };
  }
  return undefined;
}

export function hasContactPhoto(contact: ContactCard): boolean {
  return !!findContactPhotoEntry(contact);
}

/** The photo URI, for callers that cannot download a blob photo. */
export function getContactPhotoUri(contact: ContactCard): string | undefined {
  const ref = getContactPhotoRef(contact);
  return ref && 'uri' in ref ? ref.uri : undefined;
}

/**
 * Lossless PartialDate → input string: `1990-05-04`, `1990-05`, `1990`,
 * `--05-04`, `--05`, `---04`. Never pads a missing month/day with `01` (that
 * used to rewrite a year-only birthday to Jan 1 on the next save).
 */
export function partialDateToString(d: AnniversaryDate | undefined): string {
  if (!d) return '';
  if (typeof d === 'string') return d;
  if (typeof d === 'object') {
    if ('@type' in d && d['@type'] === 'Timestamp') {
      return typeof d.utc === 'string' ? d.utc.split('T')[0] : '';
    }
    const pd = d as PartialDate;
    const yr = pd.year ? String(pd.year).padStart(4, '0') : '';
    const mo = pd.month ? String(pd.month).padStart(2, '0') : '';
    const da = pd.day ? String(pd.day).padStart(2, '0') : '';
    if (yr && mo && da) return `${yr}-${mo}-${da}`;
    if (yr && mo) return `${yr}-${mo}`;
    if (yr) return yr;
    if (mo && da) return `--${mo}-${da}`;
    if (mo) return `--${mo}`;
    if (da) return `---${da}`;
  }
  return '';
}

/**
 * Parse a typed date into an RFC 9553 PartialDate. Accepts the extended and
 * basic vCard forms (`YYYY-MM-DD`, `YYYYMMDD`, `YYYY-MM`, `YYYY`, `--MM-DD`,
 * `--MMDD`, `--MM`, `---DD`) and an optional trailing time part, which is
 * dropped. Returns null for anything else - Stalwart rejects string dates, so
 * free text must never reach the server.
 */
export function stringToPartialDate(s: string): PartialDate | null {
  const datePart = s.trim().split(/[T ]/)[0];
  if (!datePart) return null;
  const mk = (year?: number, month?: number, day?: number): PartialDate | null => {
    if (month !== undefined && (month < 1 || month > 12)) return null;
    if (day !== undefined && (day < 1 || day > 31)) return null;
    const pd: PartialDate = {};
    if (year !== undefined) pd.year = year;
    if (month !== undefined) pd.month = month;
    if (day !== undefined) pd.day = day;
    return Object.keys(pd).length > 0 ? pd : null;
  };
  const n = (v: string | undefined) => (v === undefined ? undefined : parseInt(v, 10));
  let m = datePart.match(/^---(\d{2})$/);
  if (m) return mk(undefined, undefined, n(m[1]));
  m = datePart.match(/^--(\d{2})-?(\d{2})$/);
  if (m) return mk(undefined, n(m[1]), n(m[2]));
  m = datePart.match(/^--(\d{2})$/);
  if (m) return mk(undefined, n(m[1]));
  m = datePart.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  if (m) return mk(n(m[1]), n(m[2]), n(m[3]));
  m = datePart.match(/^(\d{4})-(\d{2})$/);
  if (m) return mk(n(m[1]), n(m[2]));
  m = datePart.match(/^(\d{4})$/);
  if (m) return mk(n(m[1]));
  return null;
}

/** The year, month and day a contact's date names, whichever it has. */
export function contactDateParts(dateInput: AnniversaryDate | string): { year?: number; month?: number; day?: number } {
  if (typeof dateInput === 'object' && dateInput !== null) {
    const ts = dateInput as Timestamp;
    if (ts['@type'] === 'Timestamp' && typeof ts.utc === 'string') {
      const d = new Date(ts.utc);
      return isNaN(d.getTime()) ? {} : { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
    }
    const pd = dateInput as PartialDate;
    return { year: pd.year, month: pd.month, day: pd.day };
  }
  const s = String(dateInput);
  if (s.startsWith('--')) {
    const [m, d] = s.substring(2).split('-');
    return { month: parseInt(m, 10) || undefined, day: d ? parseInt(d, 10) || undefined : undefined };
  }
  const iso = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(s);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: iso[3] ? Number(iso[3]) : undefined };
  const d = new Date(s);
  return isNaN(d.getTime()) ? {} : { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/**
 * A contact's date (birthday, anniversary) in the UI language: "15. März
 * 1988", "March 15", "1988". A date without a year (vCard "--03-15") or
 * without a day shows only what it has. Webmail lib/contact-dates.ts
 * formatContactDate (#1616); the app has no date order setting to follow.
 */
export function formatPartialDate(dateInput: AnniversaryDate | string | undefined, locale?: string): string {
  if (dateInput == null) return '';
  const { year, month, day } = contactDateParts(dateInput);
  try {
    if (month && day) {
      // A leap year, so 29 February survives without a year.
      const d = new Date(Date.UTC(year ?? 2000, month - 1, day));
      return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'long', day: 'numeric', ...(year ? { year: 'numeric' } : {}) }).format(d);
    }
    if (month) {
      const d = new Date(Date.UTC(year ?? 2000, month - 1, 1));
      return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'long', ...(year ? { year: 'numeric' } : {}) }).format(d);
    }
    if (year) return String(year);
  } catch { /* an unknown locale: below */ }
  return typeof dateInput === 'string' ? dateInput : JSON.stringify(dateInput);
}

export function getBirthday(contact: ContactCard): AnniversaryDate | undefined {
  if (!contact.anniversaries) return undefined;
  for (const ann of Object.values(contact.anniversaries)) {
    if (ann.kind === 'birth') return ann.date;
  }
  return undefined;
}

export function getDateParts(dateInput: AnniversaryDate): { year?: number; month?: number; day?: number } {
  if (typeof dateInput === 'object' && dateInput !== null) {
    if ((dateInput as Timestamp)['@type'] === 'Timestamp') {
      const ts = dateInput as Timestamp;
      const d = new Date(ts.utc);
      if (!isNaN(d.getTime())) {
        return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
      }
      return {};
    }
    const pd = dateInput as PartialDate;
    return { year: pd.year, month: pd.month, day: pd.day };
  }
  const s = String(dateInput);
  if (s.startsWith('--')) {
    const parts = s.substring(2).split('-');
    return { month: parseInt(parts[0], 10), day: parts[1] ? parseInt(parts[1], 10) : undefined };
  }
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    // Use UTC components so date-only strings and midnight timestamps stay on
    // their own calendar day west of UTC (#1726).
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
  }
  return {};
}

export function getCompletedYears(dateInput: AnniversaryDate): number | null {
  const { year, month, day } = getDateParts(dateInput);
  if (!year) return null;
  const now = new Date();
  let years = now.getFullYear() - year;
  const m = month ?? 1;
  const d = day ?? 1;
  const nowM = now.getMonth() + 1;
  const nowD = now.getDate();
  if (nowM < m || (nowM === m && nowD < d)) years -= 1;
  if (years < 0) return null;
  return years;
}

export function getPhoneFeatures(features?: Record<string, boolean>): string[] {
  if (!features) return [];
  return Object.keys(features).filter((k) => features[k]);
}

export function getActiveContexts(contexts?: Record<string, boolean>): string[] {
  if (!contexts) return [];
  return Object.keys(contexts).filter((k) => contexts[k]);
}

export function getPrimaryNickname(contact: ContactCard): string | undefined {
  if (!contact.nicknames) return undefined;
  return Object.values(contact.nicknames)[0]?.name;
}

export function formatAddress(address: {
  components?: Array<{ kind: string; value: string }>;
  full?: string;
  street?: string;
  locality?: string;
  region?: string;
  postcode?: string;
  country?: string;
}): string {
  if (address.full) return address.full;
  if (address.components && address.components.length > 0) {
    const byKind: Record<string, string[]> = {};
    for (const c of address.components) {
      if (!byKind[c.kind]) byKind[c.kind] = [];
      byKind[c.kind].push(c.value);
    }
    const street = [byKind.name, byKind.number].flat().filter(Boolean).join(' ').trim();
    const box = (byKind.postOfficeBox || []).join(' ');
    const apartment = (byKind.apartment || []).join(' ');
    const locality = (byKind.locality || []).join(' ');
    const region = (byKind.region || []).join(' ');
    const postcode = (byKind.postcode || []).join(' ');
    const country = (byKind.country || []).join(' ');
    const cityRegion = [locality, region, postcode].filter(Boolean).join(' ');
    return [box, street, apartment, cityRegion, country].filter(Boolean).join(', ');
  }
  return [
    address.street,
    [address.locality, address.region, address.postcode].filter(Boolean).join(' '),
    address.country,
  ].filter(Boolean).join(', ');
}

export function getContactKeywords(contact: ContactCard): string[] {
  if (!contact.keywords) return [];
  return Object.keys(contact.keywords).filter((k) => contact.keywords![k] && k.trim().length > 0);
}

export function isGroup(contact: ContactCard): boolean {
  return contact.kind === 'group';
}

export function matchesContactSearch(contact: ContactCard, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  if (getContactDisplayName(contact).toLowerCase().includes(q)) return true;
  if (contact.emails) {
    for (const e of Object.values(contact.emails)) {
      if (e.address?.toLowerCase().includes(q)) return true;
    }
  }
  if (contact.phones) {
    for (const p of Object.values(contact.phones)) {
      if (p.number?.toLowerCase().includes(q)) return true;
    }
  }
  if (contact.organizations) {
    for (const o of Object.values(contact.organizations)) {
      if (o.name?.toLowerCase().includes(q)) return true;
    }
  }
  if (contact.keywords) {
    for (const k of Object.keys(contact.keywords)) {
      if (k.toLowerCase().includes(q)) return true;
    }
  }
  return false;
}
