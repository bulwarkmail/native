// Deep links: `bulwarkmobile://…` app links, webmail permalinks
// (https://<webmail>/mail/message/<id> etc. - same path grammar as the
// webmail's lib/deep-links.ts) and `mailto:` URLs. Parsing is pure so it can
// be unit-tested; `handleDeepLink` performs the navigation.
import type { NavigationContainerRefWithCurrent } from '@react-navigation/native';
import type { EmailAddress } from '../api/types';
import { parseMailtoUrl } from '../lib/mailto';
import { isValidEmail, parseRecipientList } from '../lib/recipients';
import type { RootStackParamList } from './types';
import { setPendingSettingsTab } from './pending-settings-tab';
import { setPendingCalendarOpen } from './pending-calendar-open';
import {
  CALENDAR_LINK_VIEWS,
  parseCalendarLinkDate,
  setPendingCalendarDate,
  type CalendarLinkView,
} from './pending-calendar-date';
import { setPendingMailSearch } from './pending-mail-search';
import { setPendingMailFolder } from './pending-mail-folder';
import { showMailFolders, showUnifiedView } from './unified-view';
import { setPendingFilesLink } from './pending-files-link';
import { setPendingSignInLink, usePendingSignInLinkStore } from './pending-sign-in-link';
import { insecurePairingLinkError, parseQrLoginPayload, type QrLoginPayload } from '../lib/oauth';
import { MAX_ACCOUNTS } from '../lib/account-utils';

export const APP_SCHEME = 'bulwarkmobile';
// The webmail's "Link Mobile App" links (`bulwarkmail://pair?server=…&code=…`)
// and server-bootstrap links (`bulwarkmail://connect?server=…`). They sign in
// rather than navigate, so they never become a DeepLink.
export const SIGN_IN_SCHEME = 'bulwarkmail';

const UNIFIED_ROLES = ['inbox', 'sent', 'drafts', 'junk', 'archive', 'trash'] as const;
const UNIFIED_VIEWS = ['all', 'unread', 'starred'] as const;
type UnifiedRole = typeof UNIFIED_ROLES[number];
type UnifiedView = typeof UNIFIED_VIEWS[number];

export type DeepLink =
  // `jmapAccountId`: the JMAP account owning a message in a group/shared
  // mailbox (`?jmapAccount=`); `threadId` (`?thread=`) saves looking it up;
  // `action: 'reply'` opens a reply to it.
  | { kind: 'message'; emailId: string; accountId?: string; jmapAccountId?: string; threadId?: string; action?: 'reply' }
  | { kind: 'draft'; emailId: string; accountId?: string; jmapAccountId?: string }
  | { kind: 'thread'; threadId: string; accountId?: string }
  | { kind: 'folder'; ref: string; accountId?: string }
  | { kind: 'unified'; role?: UnifiedRole; view?: UnifiedView }
  | { kind: 'scheduled' }
  | { kind: 'search'; query: string }
  // `jmapAccountId`: the JMAP account owning the event (`?account=`), for
  // one on a calendar shared with the user; `accountId`: the signed-in
  // account it belongs to (`?appAccount=`, from widgets). `view` and `date`
  // (`YYYY-MM-DD`): the view and day a `/calendar/<view>/<date>` link shows.
  | { kind: 'calendar'; eventId?: string; view?: CalendarLinkView; date?: string; jmapAccountId?: string; accountId?: string }
  // `edit`: `/contacts/<id>/edit` opens the contact's editor.
  | { kind: 'contact'; contactId: string; edit?: true }
  // `/contacts/new`, with `?email=`/`?addEmail=` and `?name=`/`?addName=`.
  | { kind: 'contact-new'; email?: string; name?: string }
  | { kind: 'contacts' }
  // `path`: a folder (`/files/<folder>/<sub>`); `preview`: a file in it to
  // open (`?preview=`); `shared`: a node of a drive shared with the user
  // (`?shared=<owner>:<id>`). None of them: just the Files tab.
  | { kind: 'files'; path?: string; preview?: string; shared?: string }
  | { kind: 'settings'; tab?: string }
  | { kind: 'compose'; to: EmailAddress[]; cc: EmailAddress[]; bcc?: EmailAddress[]; subject?: string; body?: string };

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toAddresses(list: string[]): EmailAddress[] {
  return list.map((email) => ({ email }));
}

/**
 * Split a URL into path segments and query, tolerating both `scheme://host/
 * path` (https permalinks, `bulwarkmobile://mail/...` where "mail" lands in
 * the host slot) and `scheme:path` forms.
 */
function splitUrl(url: string): { segments: string[]; search: URLSearchParams } | null {
  const m = /^([a-z][a-z0-9+.-]*):(?:\/\/)?([^?#]*)(?:\?([^#]*))?/i.exec(url.trim());
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  let path = m[2];
  // For https permalinks the first segment is the webmail host; drop it and
  // an optional locale prefix (`/de/mail/...`).
  if (scheme === 'http' || scheme === 'https') {
    path = path.replace(/^[^/]*\/?/, '');
  }
  const segments = path.split('/').filter(Boolean);
  if (/^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(segments[0] ?? '') && segments.length > 1
    && ['mail', 'calendar', 'contacts', 'files', 'settings', 'compose'].includes(segments[1])) {
    segments.shift();
  }
  return { segments, search: new URLSearchParams(m[3] ?? '') };
}

export function parseDeepLink(url: string): DeepLink | null {
  if (!url) return null;
  if (isSignInSchemeUrl(url)) return null;
  if (/^mailto:/i.test(url)) {
    const parsed = parseMailtoUrl(url, { forComposer: true });
    if (!parsed) return null;
    return {
      kind: 'compose',
      to: toAddresses(parsed.to),
      cc: toAddresses(parsed.cc),
      bcc: toAddresses(parsed.bcc),
      subject: parsed.subject,
      body: parsed.body,
    };
  }

  const parts = splitUrl(url);
  if (!parts) return null;
  const { segments, search } = parts;
  const [area, kind, value] = segments;
  const accountId = search.get('account') ?? undefined;

  switch (area) {
    case 'mail': {
      const jmapAccountId = search.get('jmapAccount') ?? undefined;
      if (kind === 'message' && value) {
        const threadId = search.get('thread');
        return {
          kind: 'message',
          emailId: decodeSegment(value),
          accountId,
          ...(jmapAccountId ? { jmapAccountId } : {}),
          ...(threadId ? { threadId } : {}),
          ...(search.get('action') === 'reply' ? { action: 'reply' as const } : {}),
        };
      }
      if (kind === 'draft' && value) {
        return { kind: 'draft', emailId: decodeSegment(value), accountId, ...(jmapAccountId ? { jmapAccountId } : {}) };
      }
      if (kind === 'unified') {
        const role = search.get('role');
        const view = search.get('view');
        return {
          kind: 'unified',
          ...(role && (UNIFIED_ROLES as readonly string[]).includes(role) ? { role: role as UnifiedRole } : {}),
          ...(view && (UNIFIED_VIEWS as readonly string[]).includes(view) ? { view: view as UnifiedView } : {}),
        };
      }
      if (kind === 'scheduled') return { kind: 'scheduled' };
      if (kind === 'search') return { kind: 'search', query: search.get('q') ?? '' };
      if (kind === 'thread' && value) return { kind: 'thread', threadId: decodeSegment(value), accountId };
      if (kind === 'folder' && value) return { kind: 'folder', ref: decodeSegment(value), accountId };
      // Legacy `?email=<id>` from the webmail's older service worker.
      const legacyEmail = search.get('email');
      if (legacyEmail) return { kind: 'message', emailId: legacyEmail, accountId };
      return { kind: 'folder', ref: 'inbox', accountId };
    }
    case 'calendar': {
      if (kind === 'event' && value) {
        const jmapAccountId = search.get('account') ?? undefined;
        const appAccountId = search.get('appAccount') ?? undefined;
        return {
          kind: 'calendar',
          eventId: decodeSegment(value),
          ...(jmapAccountId ? { jmapAccountId } : {}),
          ...(appAccountId ? { accountId: appAccountId } : {}),
        };
      }
      // `/calendar/<view>[/<date>]`, or a bare `/calendar/<date>` that keeps
      // the view on screen (webmail parseCalendarPath).
      if (kind && (CALENDAR_LINK_VIEWS as readonly string[]).includes(kind)) {
        return {
          kind: 'calendar',
          view: kind as CalendarLinkView,
          ...(parseCalendarLinkDate(value) ? { date: value } : {}),
        };
      }
      return { kind: 'calendar', ...(parseCalendarLinkDate(kind) ? { date: kind } : {}) };
    }
    case 'contacts': {
      // Webmail parseContactsPath, with the older query form plugins and
      // bookmarks still emit (`?contactId=[&view=edit]`, `?addEmail=`).
      const newContact = (email: string | null, name: string | null): DeepLink => ({
        kind: 'contact-new',
        ...(email ? { email } : {}),
        ...(name ? { name } : {}),
      });
      if (kind === 'new') {
        return newContact(search.get('email') ?? search.get('addEmail'), search.get('name') ?? search.get('addName'));
      }
      const contactId = kind ? decodeSegment(kind) : search.get('contactId');
      if (contactId) {
        const edit = kind ? value === 'edit' : search.get('view') === 'edit';
        return { kind: 'contact', contactId, ...(edit ? { edit: true as const } : {}) };
      }
      if (search.get('addEmail') || search.get('addName')) {
        return newContact(search.get('addEmail'), search.get('addName'));
      }
      return { kind: 'contacts' };
    }
    case 'files': {
      // Webmail parseFilesPath.
      const parts = segments.slice(1).map(decodeSegment).filter(Boolean);
      const preview = search.get('preview') || undefined;
      const shared = search.get('shared') || undefined;
      if (parts.length === 0 && !preview && !shared) return { kind: 'files' };
      return {
        kind: 'files',
        path: `/${parts.join('/')}`,
        ...(preview ? { preview } : {}),
        ...(shared ? { shared } : {}),
      };
    }
    case 'settings':
      return { kind: 'settings', tab: kind ? decodeSegment(kind) : undefined };
    case 'compose': {
      // URLSearchParams has already decoded the values; re-encode them for
      // the mailto parser, which keeps `+` literal (toString() would write
      // spaces as `+`).
      const query = Array.from(search, ([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
      const parsed = parseMailtoUrl(`mailto:?${query}`);
      return {
        kind: 'compose',
        to: toAddresses(parsed?.to ?? []),
        cc: toAddresses(parsed?.cc ?? []),
        ...(parsed?.bcc.length ? { bcc: toAddresses(parsed.bcc) } : {}),
        subject: parsed?.subject ?? search.get('subject') ?? undefined,
        body: parsed?.body ?? search.get('body') ?? undefined,
      };
    }
    default:
      return null;
  }
}

function isSignInSchemeUrl(url: string): boolean {
  return url.trim().toLowerCase().startsWith(`${SIGN_IN_SCHEME}:`);
}

/** A `bulwarkmail://pair|connect?…` link, parsed; null for any other URL. */
export function parseSignInLink(url: string | null | undefined): QrLoginPayload | null {
  if (!url || !isSignInSchemeUrl(url)) return null;
  return parseQrLoginPayload(url);
}

/**
 * Park a sign-in link the OS delivered (a tapped link, or another app firing
 * the intent) for the login screen, which takes it (the signed-out one, or
 * Add account when someone is signed in) and asks the user before running
 * it: whoever sent it chose the webmail and the code. A pairing link for a
 * plain-http webmail is parked as a refusal instead, for the login screen to
 * say why nothing happens. Returns whether `url` was a sign-in link.
 */
export function acceptSignInLink(url: string | null | undefined): boolean {
  const payload = parseSignInLink(url);
  if (payload) {
    setPendingSignInLink(payload, 'external');
    return true;
  }
  const refusal = url && isSignInSchemeUrl(url) ? insecurePairingLinkError(url) : null;
  if (!refusal) return false;
  usePendingSignInLinkStore.getState().refuse(refusal);
  return true;
}

/**
 * Signed in, where a parked sign-in link goes: Add account, whose login
 * screen takes it, or, with no room for another account, nowhere: the link
 * is dropped before a code is spent and the caller shows the limit. 'none'
 * when nothing is parked (taken meanwhile by an Add account already open).
 */
export function routeParkedSignInLink(accountCount: number): 'add-account' | 'account-limit' | 'none' {
  const links = usePendingSignInLinkStore.getState();
  if (!links.pending && !links.refusal) return 'none';
  if (accountCount >= MAX_ACCOUNTS) {
    links.dropParked();
    return 'account-limit';
  }
  return 'add-account';
}

/**
 * What switching to the account a link or notification names came to: false
 * when that account is not signed in here (or the switch failed), true when
 * it was the active one already, 'switched' when the app moved to it.
 */
export type AccountSwitchResult = boolean | 'switched';

/**
 * After a link or notification switched accounts, the screens on the stack
 * are the old account's. Start the stack over on the new account's inbox, so
 * whatever the link opens goes on top of it and Back lands there.
 */
export function resetToAccountInbox(navigation: NavigationContainerRefWithCurrent<RootStackParamList>): void {
  showMailFolders();
  setPendingMailFolder('inbox');
  navigation.reset({ index: 0, routes: [{ name: 'MainTabs', params: { screen: 'Mail' } }] } as never);
}

/**
 * Move to the account `accountId` names, if it is not the active one, and
 * start the stack over when the app moved (resetToAccountInbox). False when
 * the account is not signed in here: nothing may be opened then.
 */
export async function enterLinkAccount(
  navigation: NavigationContainerRefWithCurrent<RootStackParamList>,
  accountId: string | undefined,
  switchAccount: ((accountId: string) => Promise<AccountSwitchResult>) | undefined,
): Promise<boolean> {
  if (!accountId || !switchAccount) return true;
  const result = await switchAccount(accountId);
  if (!result) return false;
  if (result === 'switched' && navigation.isReady()) resetToAccountInbox(navigation);
  return true;
}

export interface DeepLinkNavigator {
  navigation: NavigationContainerRefWithCurrent<RootStackParamList>;
  // Resolve a message id to its thread (EmailThread needs both). Returns
  // null when the message cannot be loaded. `jmapAccountId` names the
  // group/shared account holding it, when it is not the user's own.
  resolveThreadId: (emailId: string, jmapAccountId?: string) => Promise<string | null>;
  // Open the composer on a server draft. Resolve false when the draft cannot
  // be loaded.
  openDraft?: (emailId: string, jmapAccountId?: string) => Promise<boolean>;
  // Switch to the account a permalink names (`?account=`); resolves false
  // when that account is not signed in on this device, 'switched' when the
  // app moved to it (see AccountSwitchResult).
  switchAccount?: (accountId: string) => Promise<AccountSwitchResult>;
  openMessage?: (params: RootStackParamList['EmailThread']) => void;
  activeAccount?: () => string | null;
}

/** Navigate for a parsed link. Returns false when nothing could be opened. */
export async function handleDeepLink(link: DeepLink, nav: DeepLinkNavigator): Promise<boolean> {
  const { navigation } = nav;
  if (!navigation.isReady()) return false;

  if ('accountId' in link && !(await enterLinkAccount(navigation, link.accountId, nav.switchAccount))) return false;

  switch (link.kind) {
    case 'message': {
      const account = nav.activeAccount?.();
      const threadId = link.threadId ?? await nav.resolveThreadId(link.emailId, link.jmapAccountId);
      if (!threadId) return false;
      if (nav.activeAccount && nav.activeAccount() !== account) return false;
      // A reply opens over the message, like the reader's own Reply: the
      // reader loads it (from its cache when offline) and then opens the
      // composer, or shows why it could not.
      const params = {
        emailId: link.emailId,
        threadId,
        ...(link.jmapAccountId ? { jmapAccountId: link.jmapAccountId } : {}),
        ...(link.action === 'reply' ? { action: 'reply' as const } : {}),
      };
      if (nav.openMessage) nav.openMessage(params);
      else navigation.navigate('EmailThread', params);
      return true;
    }
    case 'draft':
      return nav.openDraft ? nav.openDraft(link.emailId, link.jmapAccountId) : false;
    case 'unified':
      // A list of the Mail tab, like a folder.
      showUnifiedView({
        ...(link.role ? { role: link.role } : {}),
        ...(link.view ? { view: link.view } : {}),
      });
      navigation.navigate('MainTabs', { screen: 'Mail' } as never);
      return true;
    case 'scheduled':
      navigation.navigate('Scheduled');
      return true;
    case 'search':
      showMailFolders();
      setPendingMailSearch(link.query);
      navigation.navigate('MainTabs', { screen: 'Mail' } as never);
      return true;
    case 'thread':
      // The reader keys on the message; without one, open the list.
      showMailFolders();
      navigation.navigate('MainTabs', { screen: 'Mail' } as never);
      return true;
    case 'folder':
      // The mail list opens the folder once its folders are loaded.
      showMailFolders();
      setPendingMailFolder(link.ref);
      navigation.navigate('MainTabs', { screen: 'Mail' } as never);
      return true;
    case 'calendar':
      // An event link opens the event like a tapped reminder does: the
      // Calendar tab looks it up by its server id.
      if (link.eventId) {
        setPendingCalendarOpen({
          kind: 'event',
          eventId: link.jmapAccountId ? `${link.jmapAccountId}:${link.eventId}` : link.eventId,
          serverId: link.eventId,
          accountId: link.jmapAccountId,
        });
      } else if (link.view || link.date) {
        // The Calendar tab moves to the view and day.
        setPendingCalendarDate({
          ...(link.view ? { view: link.view } : {}),
          ...(link.date ? { date: link.date } : {}),
        });
      }
      navigation.navigate('MainTabs', { screen: 'Calendar' } as never);
      return true;
    case 'contact':
      if (link.edit) navigation.navigate('ContactForm', { contactId: link.contactId });
      else navigation.navigate('ContactDetail', { contactId: link.contactId });
      return true;
    case 'contact-new':
      navigation.navigate('ContactForm', link.email || link.name
        ? { prefill: { ...(link.email ? { email: link.email } : {}), ...(link.name ? { name: link.name } : {}) } }
        : {});
      return true;
    case 'contacts':
      navigation.navigate('MainTabs', { screen: 'Contacts' } as never);
      return true;
    case 'files':
      // The Files tab walks to the folder once it has listed the drive.
      if (link.path || link.preview || link.shared) {
        setPendingFilesLink({
          path: link.path ?? '/',
          ...(link.preview ? { preview: link.preview } : {}),
          ...(link.shared ? { shared: link.shared } : {}),
        });
      }
      navigation.navigate('MainTabs', { screen: 'Files' } as never);
      return true;
    case 'settings':
      setPendingSettingsTab(link.tab ?? null);
      navigation.navigate('MainTabs', { screen: 'Settings' } as never);
      return true;
    case 'compose':
      navigation.navigate('Compose', {
        prefillTo: link.to,
        prefillCc: link.cc.length > 0 ? link.cc : undefined,
        prefillBcc: link.bcc?.length ? link.bcc : undefined,
        prefillSubject: link.subject,
        prefillBody: link.body,
      });
      return true;
    default:
      return false;
  }
}

/** Share-sheet payload captured natively (ACTION_SEND / SEND_MULTIPLE). */
export interface SharePayload {
  text?: string;
  subject?: string;
  // Recipients the sharing app named, as it wrote them: an address or
  // `Name <address>`.
  to?: string[];
  cc?: string[];
  bcc?: string[];
  // content:// URIs of shared files, with their MIME types, display names
  // and sizes (-1 when unknown) as reported by the providing app.
  uris?: string[];
  mimeTypes?: string[];
  names?: string[];
  sizes?: number[];
}

function sharedRecipients(list: string[] | undefined): EmailAddress[] {
  return (list ?? [])
    .flatMap(parseRecipientList)
    .filter((r) => isValidEmail(r.email))
    .map(({ name, email }) => (name ? { name, email } : { email }));
}

/**
 * Turn a share payload into a compose link: the recipients the app named,
 * else a shared `mailto:` or address becomes the recipient, and everything
 * else lands in the body.
 */
export function shareToDeepLink(share: SharePayload): DeepLink {
  const text = share.text?.trim() ?? '';
  const to = sharedRecipients(share.to);
  const cc = sharedRecipients(share.cc);
  const bcc = sharedRecipients(share.bcc);
  if (to.length + cc.length + bcc.length > 0) {
    return { kind: 'compose', to, cc, bcc, subject: share.subject, body: text || undefined };
  }
  if (/^mailto:/i.test(text)) {
    const link = parseDeepLink(text);
    if (link) return link;
  }
  const asAddress = parseMailtoUrl(`mailto:${text}`);
  if (asAddress && !text.includes(' ') && !text.includes('\n')) {
    return { kind: 'compose', to: toAddresses(asAddress.to), cc: [], subject: share.subject };
  }
  return {
    kind: 'compose',
    to: [],
    cc: [],
    subject: share.subject,
    body: text || undefined,
  };
}

/**
 * Wait until the root navigation container is ready before dispatching a deep
 * link or shared-content navigation (cold start / auth-gate flip).
 */
export async function waitForNavigationReady(
  nav: { isReady(): boolean },
  timeoutMs = 5000,
  stepMs = 50,
): Promise<boolean> {
  if (nav.isReady()) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, stepMs));
    if (nav.isReady()) return true;
  }
  return nav.isReady();
}

/**
 * Bind a NavigationContainer ref without letting an older unmounting Activity
 * root clear a newer root's attached container instance.
 */
export function createGuardedNavRefBinder<T>(
  target: { current: T | null },
): (instance: T | null) => void {
  let attached: T | null = null;
  return (instance) => {
    if (instance != null) {
      attached = instance;
      target.current = instance;
    } else if (attached != null && target.current === attached) {
      target.current = null;
      attached = null;
    }
  };
}
