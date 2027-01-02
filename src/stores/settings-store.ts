import { create } from 'zustand';
import { appThemeId, BUILTIN_THEMES } from '../theme/builtin-themes';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Identity } from '../api/types';
import { getIdentities as fetchIdentities } from '../api/identity';
import { jmapClient } from '../api/jmap-client';
import { sortIdentities } from '../lib/identity-order';
import { getActiveIdentityLogin, writeCachedIdentities } from '../lib/identity-cache';
import type { SortLevel, MessageListOrderScope } from '../lib/message-list-order';
import { MESSAGE_ZOOM_LEVELS, type MessageZoom } from '../lib/mail-reading';
import { START_TABS, type StartTab } from '../lib/start-tab';
import { WIDGET_OPACITIES, type WidgetOpacity } from '../widgets/theme';
import { APP_LOCK_GRACE_OPTIONS, type AppLockGraceSeconds } from '../lib/app-lock';
import { MAPS_PROVIDERS, type MapsProvider } from '../lib/event-links';
import { EMPTY_NOTIFICATION_MUTES, normalizeNotificationMutes, type NotificationMutes } from '../lib/notification-mutes';
import {
  EMPTY_SETTINGS_RULES,
  isLockedSetting,
  policyAllowsValue,
  policyReleasePatch,
  policySettingsPatch,
  type PolicyPatchContext,
  type SettingsRules,
} from '../lib/org-policy';

export type ExternalContentPolicy = 'allow' | 'block' | 'ask';
export type ThemeMode = 'light' | 'dark' | 'system';
// Text size, 87.5% to 200% (webmail lib/accessibility-settings.ts FONT_SIZES).
export type FontSize = 'small' | 'medium' | 'large' | 'x-large' | 'xx-large' | 'xxx-large' | 'huge';
export const FONT_SIZES: readonly FontSize[] = ['small', 'medium', 'large', 'x-large', 'xx-large', 'xxx-large', 'huge'];
export type LocalFontSize = 'default' | FontSize;
export const LOCAL_FONT_SIZES: readonly LocalFontSize[] = ['default', ...FONT_SIZES];

export function effectiveFontSize(fontSize: FontSize, mobileFontSize: LocalFontSize): FontSize {
  return mobileFontSize === 'default' ? fontSize : mobileFontSize;
}
export type Density = 'extra-compact' | 'compact' | 'regular' | 'regular-no-avatars' | 'comfortable';
export type DeleteAction = 'trash' | 'trash-and-read' | 'permanent';
export type MailAttachmentAction = 'preview' | 'download';
export type AttachmentPosition = 'beside-sender' | 'below-header';
export type PlainTextFont = 'sans' | 'mono';
export type MessageSpacing = 'auto' | 'always' | 'edge';
// a11y-reading: the webmail's reading fonts (lib/accessibility-settings.ts AppFont).
export type AppFont = 'default' | 'atkinson' | 'lexend' | 'opendyslexic';
export const APP_FONTS: readonly AppFont[] = ['default', 'atkinson', 'lexend', 'opendyslexic'];
export type ReadingWidth = 'full' | 'centered' | 'comfortable';
export const READING_WIDTHS: readonly ReadingWidth[] = ['full', 'centered', 'comfortable'];
export type ReadReceiptResponse = 'ask' | 'always' | 'never';
export type PostExportAction = 'keep' | 'archive' | 'trash';
export type SwipeAction =
  | 'none'
  | 'archive'
  | 'delete'
  | 'spam'
  | 'read'
  | 'star'
  | 'pin'
  | 'move';
export type SwipeMode = 'instant' | 'reveal';
// The open message next to the list on a wide window (#93): 'auto' when the
// window has room for both, 'off' keeps the phone's single pane at any width.
export type ReadingPane = 'auto' | 'off';
export type SignaturePosition = 'above_quote' | 'below_quote';
// With autoSelectReplyIdentity on: 'exact' = configured identities only,
// 'domain' = also same-domain catch-all addresses (rewrites From), #1000.
export type ReplyIdentityMatch = 'exact' | 'domain';
/** Where an "@" mention puts a picked contact who isn't a recipient yet; 'off' offers the recipients only. */
export type MentionAddsRecipientTo = 'to' | 'cc' | 'off';
// Actions that can be placed in the email reader's bottom quick-action bar.
// The first three are the reply family (the default bar); any reply-family
// action the user removes from the bar is relocated to the top toolbar so it
// stays reachable.
export type QuickAction =
  | 'reply'
  | 'replyAll'
  | 'forward'
  | 'delete'
  | 'archive'
  | 'markUnread'
  | 'star'
  | 'move'
  | 'spam'
  | 'tag';

export const REPLY_QUICK_ACTIONS: QuickAction[] = ['reply', 'replyAll', 'forward'];

export const ALL_QUICK_ACTIONS: QuickAction[] = [
  'reply',
  'replyAll',
  'forward',
  'delete',
  'archive',
  'markUnread',
  'star',
  'move',
  'spam',
  'tag',
];

// The reader bottom bar always shows exactly three quick actions (between the
// prev/next nav buttons). Coerce any persisted value into three unique, valid
// ids, backfilling from the reply-family default when entries are missing.
export function normalizeBottomQuickActions(value: unknown): QuickAction[] {
  const out: QuickAction[] = [];
  if (Array.isArray(value)) {
    for (const a of value) {
      if (ALL_QUICK_ACTIONS.includes(a as QuickAction) && !out.includes(a as QuickAction)) {
        out.push(a as QuickAction);
      }
    }
  }
  for (const d of REPLY_QUICK_ACTIONS) {
    if (out.length >= 3) break;
    if (!out.includes(d)) out.push(d);
  }
  return out.slice(0, 3);
}
export type ArchiveMode = 'single' | 'year' | 'month';
export type CalendarView = 'month' | 'week' | 'day' | 'agenda';
// 0 = Sunday, 1 = Monday, 6 = Saturday (same values as the webmail).
export type FirstDayOfWeek = 0 | 1 | 6;
export type TimeFormat = '12h' | '24h';
// Email-list date rendering style. Mirrors the webmail `dateFormat` setting:
//   smart    — locale-aware, age-bucketed (today→time, this week→weekday+time, older→date)
//   relative — "1h ago", "2d ago"
//   full     — always the full locale date + time
export type DateFormat = 'smart' | 'relative' | 'full';
// Order of numeric dates (the webmail `dateLocale` setting, #456): `auto`
// follows the language and the device region; the others fix it whatever
// the language - ISO (YYYY-MM-DD), day first (DD/MM/YYYY), month first
// (MM/DD/YYYY). Weekday and month names stay in the app language.
export type DateLocale = 'auto' | 'iso' | 'en-GB' | 'en-US';
export const DATE_LOCALES: readonly DateLocale[] = ['auto', 'iso', 'en-GB', 'en-US'];
export type CalendarHoverPreview = 'instant' | 'delay-500ms' | 'delay-1s' | 'delay-2s' | 'off';
export type FilesFolderLayout = 'inline' | 'sidebar';
export type FilesViewMode = 'list' | 'grid';
export type FilesSortKey = 'name' | 'size' | 'modified';
export type FilesSortDir = 'asc' | 'desc';
// Filename transform for downloads/exports (mirrors webmail SpaceReplacement).
export type SpaceReplacement = 'keep' | 'underscore' | 'dash';

// Debug log categories (mirrors the webmail's DebugCategory). Used by lib/debug.ts.
export type DebugCategory =
  | 'jmap'
  | 'calendar'
  | 'tasks'
  | 'auth'
  | 'filters'
  | 'email'
  | 'push'
  | 'contacts';

export const ALL_DEBUG_CATEGORIES: DebugCategory[] = [
  'jmap', 'calendar', 'tasks', 'auth', 'filters', 'email', 'push', 'contacts',
];

const STORAGE_KEY = 'webmail:settings:v1';

export interface SidebarApp {
  id: string;
  name: string;
  url: string;
  icon: string;
  openMode: 'tab' | 'inline';
  showOnMobile: boolean;
}

export interface PersistedSettings {
  // Privacy & content
  externalContentPolicy: ExternalContentPolicy;
  trustedSenders: string[];
  // null = not decided yet and treated as on (isTrustedSendersSyncOn);
  // false = the user turned it off in Content & Senders.
  trustedSendersAddressBook: boolean | null;
  senderFavicons: boolean;
  hideInlineImageAttachments: boolean;
  // Mobile-only, device-local: block screenshots and screen recordings and
  // hide the app's content in the recent-apps switcher (lib/screen-privacy).
  blockScreenshots: boolean;
  appLockEnabled: boolean;
  appLockGraceSeconds: AppLockGraceSeconds;

  // Language, region & time
  dateFormat: DateFormat;
  dateLocale: DateLocale;
  timeFormat: TimeFormat;

  // Unified inbox: also pull in group/shared inboxes reachable through each
  // logged-in account (parity with the webmail `includeGroupInUnified` setting).
  includeGroupInUnified: boolean;

  // Contacts
  groupContactsByLetter: boolean;
  // Sort (and group) the contact list by surname instead of given name so
  // family members sit together (#963).
  sortContactsByLastName: boolean;
  // The Directory entry in Contacts (webmail #1457). Recipient suggestions,
  // sharing and free/busy use the directory either way.
  showContactsDirectory: boolean;

  // Appearance
  theme: ThemeMode;
  fontSize: FontSize;
  mobileFontSize: LocalFontSize;
  density: Density;
  showToolbarLabels: boolean;
  showCalendarTab: boolean;
  showContactsTab: boolean;
  showFilesTab: boolean;
  openAtStart: StartTab;
  widgetOpacity: WidgetOpacity;
  widgetOpacities: Record<string, WidgetOpacity>;
  animationsEnabled: boolean;
  emailAlwaysLightMode: boolean;
  activeThemeId: string | null;

  // a11y-reading: Settings > Accessibility (webmail lib/accessibility-
  // settings.ts, same keys for export/import). The reading font for the
  // app's text and plain-text mail (theme/reading-fonts).
  appFont: AppFont;
  readingWidth: ReadingWidth;
  // Tag and calendar colours drawn in the colour-blind-safe palette
  // (lib/cvd-palette, theme/colors).
  colorBlindPalette: boolean;
  // Simpler wording in English and German (locales/<code>/plain.json,
  // i18n/index, stores/locale-store).
  plainLanguage: boolean;

  // Composing
  autoSelectReplyIdentity: boolean;
  replyIdentityMatch: ReplyIdentityMatch;
  attachmentReminderEnabled: boolean;
  attachmentReminderKeywords: string[];
  plainTextMode: boolean;
  // Optional confirms before sending, deleting and archiving (webmail
  // 1.19 accessibility settings, lib/accessibility-settings.ts).
  sendConfirmation: boolean;
  confirmDelete: boolean;
  confirmArchive: boolean;
  // Undo-send window: every send is deferred by this many seconds (via the
  // server's FUTURERELEASE support) so it can be cancelled. 0 = send instantly.
  sendDelaySeconds: number;
  // Signature placement in replies/forwards and the RFC 3676 "-- " separator.
  signaturePosition: SignaturePosition;
  signatureSeparatorEnabled: boolean;
  // Insert the signature automatically in new messages / in replies,
  // forwards and quick replies (webmail #1493).
  signatureNewMailEnabled: boolean;
  signatureReplyForwardEnabled: boolean;
  // Pre-check "request read receipt" in the composer.
  requestReadReceiptDefault: boolean;
  requestDsnDefault: boolean;
  // Confirm before sending a message without a subject (#684).
  emptySubjectWarningEnabled: boolean;
  // Confirm before sending a message with unfilled placeholders like [TIME] or TODO.
  placeholderWarningEnabled: boolean;
  // Draft autosave debounce, milliseconds.
  autoSaveDraftInterval: number;
  // Character separating user from tag (e.g. "user+tag@"), RFC 5233.
  subAddressDelimiter: string;
  // Default sender identity per JMAP account id (#507).
  preferredIdentityIds: Record<string, string>;

  // Reading
  markAsReadDelay: number;
  markReadOnReply: boolean;
  deleteAction: DeleteAction;
  permanentlyDeleteJunk: boolean;
  returnToListAfterAction: boolean;
  showPreview: boolean;
  // Offer the one-time code of a sign-in mail as a copy chip in the list
  // (for a day) and in the reader.
  showVerificationCodes: boolean;
  // The attached files under each list row (webmail showAttachmentChips,
  // #1604). The paperclip and the verification code chip show either way.
  showAttachmentChips: boolean;
  emailsPerPage: number;
  // Mail list sort order: oldest-first when true. Applies to every mailbox
  // (the JMAP Email/query sorts by receivedAt).
  mailSortAscending: boolean;
  disableThreading: boolean;
  // Configurable list order (#718): presets / up to 3 levels mapped onto the
  // JMAP sort, applied to the Inbox only or to every folder. Same shape as
  // the webmail so a settings blob round-trips.
  messageListOrder: SortLevel[];
  messageListOrderScope: MessageListOrderScope;
  // Load sender favicons inside Junk (off by default, webmail 1.5.1).
  showAvatarsInJunk: boolean;
  // Show the "/ total" part of the folder counts in the drawer (#498).
  showFolderTotalCount: boolean;
  // A shared account with an Inbox as one row in the drawer (webmail
  // compactSharedMailboxes, #1483).
  compactSharedMailboxes: boolean;
  // Opening a folder drops an active search and filters and browses it,
  // instead of re-running the search there (#553, the default).
  clearSearchOnFolderChange: boolean;
  // "Search in": where a new search looks, all folders (but Spam and Trash)
  // or only the open one (webmail searchDefaultScope, #1485).
  searchDefaultScope: 'all' | 'folder';
  // Unified views span every logged-in account instead of just the active
  // one (own + its shared/group folders). Off by default like the webmail.
  unifiedCrossAccount: boolean;
  // Cross-folder entries of the unified mailbox (All unread / All starred /
  // All mail over the inbox and custom folders). They always come with the
  // unified section; these opt them in without it, e.g. for a single account
  // (parity with the webmail toggles of the same names, off by default).
  enableCrossUnreadView: boolean;
  enableCrossStarredView: boolean;
  enableCrossAllView: boolean;
  mailAttachmentAction: MailAttachmentAction;
  attachmentPosition: AttachmentPosition;
  // Reader body: font for text/plain bodies (#830), gutter around the body,
  // how to answer read-receipt requests (RFC 8098) and what to do with a
  // message after it was exported as .eml.
  plainTextFont: PlainTextFont;
  messageSpacing: MessageSpacing;
  messageZoom: MessageZoom;
  readReceiptResponse: ReadReceiptResponse;
  postExportAction: PostExportAction;

  // Layout / list interactions
  swipeLeftAction: SwipeAction;
  swipeRightAction: SwipeAction;
  swipeMode: SwipeMode;
  // Mail list and reading pane side by side on a wide window (#93).
  readingPane: ReadingPane;

  // Email reader's bottom quick-action bar (3 slots). Defaults to the reply
  // family; reply-family actions removed from here move to the top toolbar.
  bottomQuickActions: QuickAction[];

  // Archive
  archiveMode: ArchiveMode;

  // Calendar
  calendarDefaultView: CalendarView;
  calendarFirstDayOfWeek: FirstDayOfWeek;
  calendarTimeFormat: TimeFormat;
  calendarShowTimeInMonth: boolean;
  calendarShowWeekNumbers: boolean;
  // How the month view draws events with a start time (#1449). Same key as the webmail's.
  calendarMonthTimedEvents: 'bar' | 'text' | 'dot';
  // Scroll continuously through months, weeks and days (#759) instead of
  // one period at a time. Same key as the webmail's setting.
  calendarFreeScroll: boolean;
  calendarHoverPreview: CalendarHoverPreview;
  // IANA zone the calendar works in, or 'auto' to follow the device (#755).
  // Same key semantics as the webmail's `timeZone` setting.
  calendarTimeZone: string;
  mapsProvider: MapsProvider;
  showBirthdayCalendar: boolean;
  enableCalendarTasks: boolean;
  showTasksOnCalendar: boolean;
  // Per-viewer color overrides for shared calendars, keyed by
  // sharedCalendarColorKey(). Lets the user recolor calendars shared with
  // them without changing the owner's color (parity with webmail #345).
  sharedCalendarColors: Record<string, string>;
  // Local default shared calendar/address book per login (`calendar:<login>`, `book:<login>`).
  sharedCollectionDefaults: Record<string, string>;

  // Files
  filesFolderLayout: FilesFolderLayout;
  filesDefaultViewMode: FilesViewMode;
  filesDefaultSortKey: FilesSortKey;
  filesDefaultSortDir: FilesSortDir;
  filesShowIcons: boolean;
  filesColoredIcons: boolean;
  filesShowThumbnails: boolean;
  filesShowHiddenFiles: boolean;

  // Notifications. Sound/vibration live in the Android notification channel
  // (the OS owns them after channel creation), so there are no sound keys.
  emailNotificationsEnabled: boolean;
  doNotDisturb: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  // Accounts and folders whose new mail does not notify (#78), keyed by the
  // server's JMAP ids; see lib/notification-mutes.
  notificationMutes: NotificationMutes;
  calendarNotificationsEnabled: boolean;
  calendarInvitationParsingEnabled: boolean;
  // Inbox unread count on the app icon (iOS, see lib/app-badge). Same
  // preference as the webmail's `faviconUnreadBadge` (tab and app icon).
  appIconUnreadBadge: boolean;

  // Sidebar apps
  sidebarApps: SidebarApp[];
  keepAppsLoaded: boolean;

  // Filters UI state
  filtersExpandedView: boolean;

  // Debug logging (see lib/debug.ts). Persisted like the webmail so a support
  // session survives restarts.
  debugMode: boolean;
  debugCategories: Record<DebugCategory, boolean>;

  // Downloads / export filenames: templates and a filename transform applied
  // when exporting a message as .eml or saving an attachment.
  emailExportTemplate: string;
  attachmentExportTemplate: string;
  exportSpaceReplacement: SpaceReplacement;
  exportLowercase: boolean;
  exportStripDiacritics: boolean;

  // Offline mail cache: download recent message bodies in the background so
  // they can be opened without network. Days windows the lookback. Attachment
  // caching is intentionally not implemented yet — bodies-only is much
  // smaller and covers the "open recent mail offline" UX on its own.
  offlineCacheEnabled: boolean;
  showOfflineCacheBanner: boolean;
  offlineCacheDays: number;
  // Hard cap on the on-disk body cache, in megabytes. When a sync pushes the
  // cache past this, the oldest messages are evicted to fit.
  offlineCacheMaxMB: number;

  // Settings sync (#117): the settings are kept in an account's mailbox, so
  // the user's other devices and this one have the same (lib/settings-sync).
  // Which account, with several signed in: null until the first one is
  // taken (stores/settings-sync-store).
  settingsSyncEnabled: boolean;
  settingsSyncAccountId: string | null;

  // calendar: the colour of the virtual Birthdays calendar (webmail
  // birthdayCalendarColor).
  birthdayCalendarColor: string;
  // platform: Settings > Accessibility. How long toasts with an action
  // (Undo) and errors stay, in seconds (webmail toastDuration, 5 to 60, 0 =
  // until closed); -1 = automatic: 5 s, or 20 s while a screen reader is
  // on (lib/toast-duration).
  toastDuration: number;
  // Push only for mail that lands in the Inbox (webmail #983, same key).
  pushNotifyInboxOnly: boolean;
  // reader: the quick reply box under a conversation can be turned off
  // (webmail #1370, same key as the webmail's for export/import).
  quickReplyEnabled: boolean;
  // calendar2: events as a light tint of their calendar colour with a
  // coloured bar at the start, instead of solid blocks (webmail
  // calendarTintedEvents, same key).
  calendarTintedEvents: boolean;
  // mentions: "@" in the message body offers the recipients and inserts a
  // first name (webmail recipientMentionsEnabled), and where a picked
  // contact who isn't a recipient yet goes (mentionAddsRecipientTo). Same
  // keys as the webmail's for export/import.
  recipientMentionsEnabled: boolean;
  mentionAddsRecipientTo: MentionAddsRecipientTo;
  // Keys the user changed themselves (webmail #1248, same key). An
  // organisation default only fills in settings not listed here.
  explicitSettings: string[];
}

export const DEFAULT_PERSISTED: PersistedSettings = {
  dateFormat: 'smart',
  dateLocale: 'auto',
  timeFormat: '24h',
  includeGroupInUnified: true,

  externalContentPolicy: 'ask',
  trustedSenders: [],
  trustedSendersAddressBook: null,
  senderFavicons: false,
  hideInlineImageAttachments: true,
  blockScreenshots: false,
  appLockEnabled: false,
  appLockGraceSeconds: 0,

  groupContactsByLetter: true,
  sortContactsByLastName: false,
  showContactsDirectory: true,

  theme: 'system',
  fontSize: 'medium',
  mobileFontSize: 'default',
  density: 'regular',
  showToolbarLabels: true,
  showCalendarTab: true,
  showContactsTab: true,
  showFilesTab: true,
  openAtStart: 'mail',
  widgetOpacity: 100,
  widgetOpacities: {},
  animationsEnabled: true,
  emailAlwaysLightMode: false,
  activeThemeId: null,
  // a11y-reading:
  appFont: 'default',
  readingWidth: 'full',
  colorBlindPalette: false,
  plainLanguage: false,

  autoSelectReplyIdentity: false,
  replyIdentityMatch: 'domain',
  attachmentReminderEnabled: true,
  // Same multilingual list as the webmail so a synced/imported settings blob
  // does not flip the reminder behaviour between clients.
  attachmentReminderKeywords: [
    // English
    'attached', 'attachment', 'attachments', 'see attached', 'find attached', 'please find attached',
    // German
    'angehängt', 'anhang', 'anbei', 'im anhang',
    // French
    'ci-joint', 'pièce jointe',
    // Spanish
    'adjunto', 'adjunta', 'en adjunto',
    // Italian
    'allegato', 'in allegato',
    // Dutch
    'bijgevoegd', 'bijlage',
    // Portuguese
    'em anexo', 'anexo',
    // Polish
    'w załączniku',
    // Russian
    'во вложении',
    // Japanese
    '添付',
    // Chinese
    '附件',
    // Korean
    '첨부',
    // Latvian
    'pielikumā',
  ],
  plainTextMode: false,
  sendConfirmation: false,
  confirmDelete: false,
  confirmArchive: false,
  // Undo send is on by default with 5 seconds (webmail 1.21).
  sendDelaySeconds: 5,
  signaturePosition: 'below_quote',
  signatureSeparatorEnabled: true,
  signatureNewMailEnabled: true,
  signatureReplyForwardEnabled: true,
  requestReadReceiptDefault: false,
  requestDsnDefault: false,
  emptySubjectWarningEnabled: true,
  placeholderWarningEnabled: true,
  autoSaveDraftInterval: 60000,
  subAddressDelimiter: '+',
  preferredIdentityIds: {},

  markAsReadDelay: 0,
  markReadOnReply: true,
  deleteAction: 'trash',
  permanentlyDeleteJunk: false,
  returnToListAfterAction: true,
  showPreview: true,
  showVerificationCodes: true,
  showAttachmentChips: true,
  emailsPerPage: 25,
  mailSortAscending: false,
  disableThreading: false,
  messageListOrder: [],
  messageListOrderScope: 'inbox',
  showAvatarsInJunk: false,
  showFolderTotalCount: false,
  compactSharedMailboxes: false,
  clearSearchOnFolderChange: false,
  searchDefaultScope: 'all',
  unifiedCrossAccount: true,
  enableCrossUnreadView: false,
  enableCrossStarredView: false,
  enableCrossAllView: false,
  mailAttachmentAction: 'preview',
  attachmentPosition: 'beside-sender',
  plainTextFont: 'sans',
  messageSpacing: 'auto',
  messageZoom: 100,
  readReceiptResponse: 'ask',
  postExportAction: 'keep',

  swipeLeftAction: 'archive',
  swipeRightAction: 'read',
  swipeMode: 'instant',
  readingPane: 'auto',

  bottomQuickActions: ['reply', 'replyAll', 'forward'],

  archiveMode: 'single',

  calendarDefaultView: 'month',
  calendarFirstDayOfWeek: 1,
  calendarTimeFormat: '24h',
  calendarShowTimeInMonth: true,
  calendarShowWeekNumbers: false,
  calendarMonthTimedEvents: 'bar',
  calendarFreeScroll: true,
  calendarHoverPreview: 'delay-500ms',
  calendarTimeZone: 'auto',
  mapsProvider: 'system',
  showBirthdayCalendar: false,
  // On for new installs, as in the webmail 1.21: tasks show where the server
  // has calendars (Stalwart keeps them as CalendarEvent objects of @type Task).
  enableCalendarTasks: true,
  showTasksOnCalendar: true,
  sharedCalendarColors: {},
  sharedCollectionDefaults: {},

  filesFolderLayout: 'inline',
  filesDefaultViewMode: 'list',
  filesDefaultSortKey: 'name',
  filesDefaultSortDir: 'asc',
  filesShowIcons: true,
  filesColoredIcons: true,
  filesShowThumbnails: true,
  filesShowHiddenFiles: false,

  emailNotificationsEnabled: true,
  doNotDisturb: false,
  quietHoursEnabled: false,
  quietHoursStart: '22:00',
  quietHoursEnd: '07:00',
  notificationMutes: EMPTY_NOTIFICATION_MUTES,
  calendarNotificationsEnabled: true,
  calendarInvitationParsingEnabled: true,
  appIconUnreadBadge: true,

  sidebarApps: [],
  keepAppsLoaded: false,

  filtersExpandedView: false,

  debugMode: false,
  debugCategories: {
    jmap: true,
    calendar: true,
    tasks: true,
    auth: true,
    filters: true,
    email: true,
    push: true,
    contacts: true,
  },

  emailExportTemplate: '{date} ({from}-{to}) {subject}',
  attachmentExportTemplate: '{filename}',
  exportSpaceReplacement: 'keep',
  exportLowercase: false,
  exportStripDiacritics: false,

  offlineCacheEnabled: false,
  showOfflineCacheBanner: true,
  offlineCacheDays: 7,
  offlineCacheMaxMB: 50,

  settingsSyncEnabled: true,
  settingsSyncAccountId: null,

  // calendar:
  birthdayCalendarColor: '#eab308',
  // platform:
  toastDuration: -1,
  pushNotifyInboxOnly: false,
  // reader:
  quickReplyEnabled: true,
  // calendar2:
  calendarTintedEvents: false,
  // mentions:
  recipientMentionsEnabled: true,
  mentionAddsRecipientTo: 'to',
  explicitSettings: [],
};

export interface SettingsState extends PersistedSettings {
  identities: Identity[];
  /** The signed-in account (server, login, JMAP account) `identities` were read for. */
  identitiesFor: string | null;
  loading: boolean;
  error: string | null;
  hydrated: boolean;

  /** Read the identities; concurrent calls share one request. */
  fetchIdentities: () => Promise<void>;
  /** Replace the active account's identities after a fresh server read elsewhere (e.g. composer). */
  setFreshIdentities: (identities: Identity[], localAccountId?: string | null) => void;
  /**
   * Read the identities only when they are not held for the signed-in account
   * yet. An account without identities is not asked again on every call.
   */
  ensureIdentities: () => Promise<void>;
  hydrate: () => Promise<void>;
  /**
   * Forget the preferred sender identity of these JMAP accounts: the id names
   * an identity of a server that was replaced (lib/server-change), which the
   * new one may have given to another address.
   */
  forgetPreferredIdentities: (jmapAccountIds: string[]) => Promise<void>;

  // Generic setter — preferred for new code.
  updateSetting: <K extends keyof PersistedSettings>(
    key: K,
    value: PersistedSettings[K],
  ) => void;

  // Legacy named setters — preserved so existing call sites keep working.
  setExternalContentPolicy: (policy: ExternalContentPolicy) => void;
  setSenderFavicons: (enabled: boolean) => void;
  setGroupContactsByLetter: (enabled: boolean) => void;
  setTheme: (theme: ThemeMode) => void;
  setFontSize: (size: FontSize) => void;
  setMobileFontSize: (mobileFontSize: LocalFontSize) => void;
  setDensity: (density: Density) => void;
  setWidgetOpacityOverride: (widgetName: string, opacity: WidgetOpacity | null) => void;
  setShowToolbarLabels: (enabled: boolean) => void;
  setAnimationsEnabled: (enabled: boolean) => void;
  setEmailAlwaysLightMode: (enabled: boolean) => void;
  setAutoSelectReplyIdentity: (enabled: boolean) => void;
  setAttachmentReminderEnabled: (enabled: boolean) => void;
  setAttachmentReminderKeywords: (keywords: string[]) => void;
  setSwipeLeftAction: (action: SwipeAction) => void;
  setSwipeRightAction: (action: SwipeAction) => void;
  setSwipeMode: (mode: SwipeMode) => void;
  setArchiveMode: (mode: ArchiveMode) => void;

  // Trusted senders
  addTrustedSender: (email: string) => void;
  removeTrustedSender: (email: string) => void;
  isSenderTrusted: (email: string) => boolean;

  // Shared-calendar color overrides
  setSharedCalendarColor: (key: string, color: string) => void;
  removeSharedCalendarColor: (key: string) => void;

  // Sidebar apps
  addSidebarApp: (app: Omit<SidebarApp, 'id'>) => void;
  updateSidebarApp: (id: string, updates: Partial<Omit<SidebarApp, 'id'>>) => void;
  removeSidebarApp: (id: string) => void;
  reorderSidebarApps: (apps: SidebarApp[]) => void;

  /**
   * Take settings another device changed (stores/settings-sync-store):
   * `values` by key, already checked with acceptSyncedValue, and the keys
   * another device put back to their default. They count as chosen or not
   * as they did there, and the organisation's locks hold over them.
   */
  applySyncedSettings: (values: Partial<PersistedSettings>, resets: (keyof PersistedSettings)[]) => void;

  /**
   * Apply what the active account's organisation policy does to the
   * settings (lib/org-policy). Values the previous rules imposed and these
   * don't go back to the default.
   */
  applyPolicyRules: (rules: SettingsRules) => void;

  // Restore every persisted key to its default (keeps identities/session state).
  resetToDefaults: () => void;
  resetSettings: (keys: (keyof PersistedSettings)[]) => void;
  // JSON blob in the webmail's export shape (lib/settings export) so a file
  // round-trips between the two clients. See SETTINGS_KEY_MAP.
  exportSettings: () => string;
  // Returns false when the JSON is not a settings object. Unknown keys and
  // invalid values are ignored; device-local keys are never imported.
  importSettings: (json: string) => boolean;

  reset: () => void;
}

const PERSIST_KEYS: (keyof PersistedSettings)[] = Object.keys(
  DEFAULT_PERSISTED,
) as (keyof PersistedSettings)[];

function snapshot(state: SettingsState): PersistedSettings {
  const out: Record<string, unknown> = {};
  for (const k of PERSIST_KEYS) {
    out[k] = state[k];
  }
  return out as unknown as PersistedSettings;
}

function persist(state: PersistedSettings): void {
  void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(state)).catch((err) => {
    console.warn('[settings-store] persist failed', err);
  });
}

const oneOf = (values: readonly unknown[]) => (v: unknown) => values.includes(v);
const intBetween = (min: number, max: number) => (v: unknown) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const stringArray = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');

export const SWIPE_ACTIONS: SwipeAction[] = ['none', 'archive', 'delete', 'spam', 'read', 'star', 'pin', 'move'];

// Per-key validators applied on hydrate and import. A value that fails falls
// back to the default rather than flowing into the UI (a corrupt
// `density: "x"` used to break every row-height lookup).
const VALIDATORS: Partial<Record<keyof PersistedSettings, (v: unknown) => boolean>> = {
  externalContentPolicy: oneOf(['allow', 'block', 'ask']),
  trustedSenders: stringArray,
  dateFormat: oneOf(['smart', 'relative', 'full']),
  dateLocale: oneOf(DATE_LOCALES),
  timeFormat: oneOf(['12h', '24h']),
  theme: oneOf(['light', 'dark', 'system']),
  messageListOrderScope: oneOf(['inbox', 'all']),
  // Levels are sanitized by the consumer (lib/message-list-order sanitizeSortLevels).
  messageListOrder: (v) => Array.isArray(v),
  fontSize: oneOf(FONT_SIZES),
  mobileFontSize: oneOf(LOCAL_FONT_SIZES),
  // a11y-reading:
  appFont: oneOf(APP_FONTS),
  readingWidth: oneOf(READING_WIDTHS),
  density: oneOf(['extra-compact', 'compact', 'regular', 'regular-no-avatars', 'comfortable']),
  attachmentReminderKeywords: stringArray,
  // Same set the webmail accepts (stores/settings-store.ts importSettings).
  sendDelaySeconds: oneOf([0, 5, 10, 30, 60]),
  signaturePosition: oneOf(['above_quote', 'below_quote']),
  replyIdentityMatch: oneOf(['exact', 'domain']),
  autoSaveDraftInterval: intBetween(1000, 3600000),
  // RFC 5321 atext specials minus alphanumerics and "@" (lib/sub-addressing).
  subAddressDelimiter: (v) => typeof v === 'string' && /^[!#$%&'*+\-./=?^_`{|}~]$/.test(v),
  preferredIdentityIds: (v) => !!v && typeof v === 'object' && !Array.isArray(v)
    && Object.values(v as Record<string, unknown>).every((x) => typeof x === 'string'),
  markAsReadDelay: (v) => typeof v === 'number' && Number.isFinite(v) && v >= -1,
  markReadOnReply: (v) => typeof v === 'boolean',
  mapsProvider: oneOf(MAPS_PROVIDERS),
  sharedCollectionDefaults: (v) => !!v && typeof v === 'object' && !Array.isArray(v)
    && Object.values(v as Record<string, unknown>).every((x) => typeof x === 'string'),
  deleteAction: oneOf(['trash', 'trash-and-read', 'permanent']),
  emailsPerPage: intBetween(1, 500),
  mailAttachmentAction: oneOf(['preview', 'download']),
  attachmentPosition: oneOf(['beside-sender', 'below-header']),
  plainTextFont: oneOf(['sans', 'mono']),
  messageSpacing: oneOf(['auto', 'always', 'edge']),
  messageZoom: oneOf(MESSAGE_ZOOM_LEVELS),
  readReceiptResponse: oneOf(['ask', 'always', 'never']),
  postExportAction: oneOf(['keep', 'archive', 'trash']),
  swipeLeftAction: oneOf(SWIPE_ACTIONS),
  swipeRightAction: oneOf(SWIPE_ACTIONS),
  swipeMode: oneOf(['instant', 'reveal']),
  readingPane: oneOf(['auto', 'off']),
  appLockEnabled: (v) => typeof v === 'boolean',
  appLockGraceSeconds: oneOf(APP_LOCK_GRACE_OPTIONS),
  showCalendarTab: (v) => typeof v === 'boolean',
  showContactsTab: (v) => typeof v === 'boolean',
  showFilesTab: (v) => typeof v === 'boolean',
  openAtStart: oneOf(START_TABS),
  widgetOpacity: oneOf(WIDGET_OPACITIES),
  widgetOpacities: (v) => !!v && typeof v === 'object' && !Array.isArray(v)
    && Object.values(v as Record<string, unknown>).every((x) => (WIDGET_OPACITIES as readonly unknown[]).includes(x)),
  archiveMode: oneOf(['single', 'year', 'month']),
  calendarDefaultView: oneOf(['month', 'week', 'day', 'agenda']),
  calendarFirstDayOfWeek: oneOf([0, 1, 6]),
  calendarTimeFormat: oneOf(['12h', '24h']),
  calendarHoverPreview: oneOf(['instant', 'delay-500ms', 'delay-1s', 'delay-2s', 'off']),
  calendarMonthTimedEvents: oneOf(['bar', 'text', 'dot']),
  filesFolderLayout: oneOf(['inline', 'sidebar']),
  filesDefaultViewMode: oneOf(['list', 'grid']),
  filesDefaultSortKey: oneOf(['name', 'size', 'modified']),
  filesDefaultSortDir: oneOf(['asc', 'desc']),
  exportSpaceReplacement: oneOf(['keep', 'underscore', 'dash']),
  offlineCacheDays: intBetween(1, 3650),
  offlineCacheMaxMB: intBetween(1, 100000),
  // platform:
  toastDuration: oneOf([-1, 0, 5, 10, 20, 60]),
  doNotDisturb: (v) => typeof v === 'boolean',
  quietHoursEnabled: (v) => typeof v === 'boolean',
  quietHoursStart: (v) => typeof v === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(v),
  quietHoursEnd: (v) => typeof v === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(v),
  // mentions:
  mentionAddsRecipientTo: oneOf(['to', 'cc', 'off']),
  explicitSettings: stringArray,
  // The two settings whose default is null: nothing but these says what a
  // chosen value looks like.
  activeThemeId: (v) => typeof v === 'string' && v.length > 0,
  trustedSendersAddressBook: (v) => typeof v === 'boolean',
  settingsSyncAccountId: (v) => typeof v === 'string' && v.length > 0,
  sidebarApps: (v) => Array.isArray(v) && v.every((a) =>
    a && typeof a === 'object'
    && typeof (a as SidebarApp).id === 'string'
    && typeof (a as SidebarApp).name === 'string'
    && typeof (a as SidebarApp).url === 'string'),
};

/**
 * A stored or imported value of `k` as the store keeps it, or undefined when
 * it isn't one: only a value whose basic shape matches the default and that
 * the per-key validator (when there is one) accepts.
 */
function adoptValue(k: keyof PersistedSettings, v: unknown): unknown {
  if (v === undefined || v === null) return undefined;
  const def = DEFAULT_PERSISTED[k];
  const validator = VALIDATORS[k];
  if (validator && !validator(v)) return undefined;
  if (k === 'bottomQuickActions') return normalizeBottomQuickActions(v);
  if (k === 'notificationMutes') return normalizeNotificationMutes(v);
  // No default to compare the shape with: the validator has decided.
  if (def === null) return validator ? v : undefined;
  if (Array.isArray(def)) return Array.isArray(v) ? v : undefined;
  if (typeof def === 'object') {
    return typeof v === 'object' && !Array.isArray(v) ? { ...(def as object), ...(v as object) } : undefined;
  }
  return typeof def === typeof v ? v : undefined;
}

export function mergeWithDefaults(parsed: Partial<PersistedSettings>): PersistedSettings {
  const out: Record<string, unknown> = { ...DEFAULT_PERSISTED };
  for (const k of PERSIST_KEYS) {
    const v = adoptValue(k, parsed[k]);
    if (v !== undefined) out[k] = v;
  }
  return out as unknown as PersistedSettings;
}

// RN key → webmail key for the keys whose names differ. Everything else is
// exported under its own name. Device-local keys (DEVICE_LOCAL_KEYS) are
// never exported or imported. Settings sync stores the settings under the
// same webmail names (docs/settings-sync.md).
export const SETTINGS_KEY_MAP: Partial<Record<keyof PersistedSettings, string>> = {
  calendarFirstDayOfWeek: 'firstDayOfWeek',
  calendarTimeZone: 'timeZone',
  calendarShowTimeInMonth: 'showTimeInMonthView',
  calendarShowWeekNumbers: 'showWeekNumbers',
  emailExportTemplate: 'emailDownloadTemplate',
  attachmentExportTemplate: 'attachmentDownloadTemplate',
  exportSpaceReplacement: 'filenameSpaceReplacement',
  exportLowercase: 'filenameLowercase',
  exportStripDiacritics: 'filenameStripDiacritics',
  filtersExpandedView: 'expandedFilterView',
  appIconUnreadBadge: 'faviconUnreadBadge',
};

// Keys that describe this device rather than the user's preferences.
export const DEVICE_LOCAL_KEYS: ReadonlySet<keyof PersistedSettings> = new Set<keyof PersistedSettings>([
  'mobileFontSize',
  'messageZoom',
  'openAtStart',
  'widgetOpacity',
  'widgetOpacities',
  'showCalendarTab',
  'showContactsTab',
  'showFilesTab',
  'swipeMode',
  'readingPane',
  'bottomQuickActions',
  'offlineCacheEnabled',
  'showOfflineCacheBanner',
  'offlineCacheDays',
  'offlineCacheMaxMB',
  'mailSortAscending',
  'filesFolderLayout',
  'filesDefaultViewMode',
  'filesDefaultSortKey',
  'filesDefaultSortDir',
  'filesShowIcons',
  'filesColoredIcons',
  'filesShowThumbnails',
  'filesShowHiddenFiles',
  'calendarDefaultView',
  'blockScreenshots',
  'appLockEnabled',
  'appLockGraceSeconds',
  'quietHoursEnabled',
  'quietHoursStart',
  'quietHoursEnd',
  'settingsSyncEnabled',
  'settingsSyncAccountId',
]);

/**
 * Settings an export carries that still don't sync between devices
 * (lib/settings-sync), because another device can't simply take them over:
 * - notifications depend on this device's permission and its push
 *   registration, which switching them off takes down;
 * - the maps are keyed by the JMAP ids of the accounts signed in here, and
 *   the app fills some of them in by itself;
 * - trusted senders grow with every reply and would need merging sender by
 *   sender; "Sync trusted senders with contacts" already shares them;
 * - the list order goes with the direction, which is a device setting
 *   (mailSortAscending), and a change of it has to re-read the lists;
 * - debug logging is for the device being looked at.
 */
export const UNSYNCED_SETTING_KEYS: ReadonlySet<keyof PersistedSettings> = new Set<keyof PersistedSettings>([
  'emailNotificationsEnabled',
  'calendarNotificationsEnabled',
  'pushNotifyInboxOnly',
  'appIconUnreadBadge',
  'notificationMutes',
  'preferredIdentityIds',
  'sharedCalendarColors',
  'sharedCollectionDefaults',
  'mapsProvider',
  'markReadOnReply',
  'trustedSenders',
  'messageListOrder',
  'messageListOrderScope',
  'debugMode',
  'debugCategories',
]);

/** The settings that sync between devices. */
export const SYNCED_SETTING_KEYS: readonly (keyof PersistedSettings)[] = PERSIST_KEYS.filter(
  (k) => !DEVICE_LOCAL_KEYS.has(k) && !UNSYNCED_SETTING_KEYS.has(k) && k !== 'explicitSettings',
);

/**
 * A change the user made to the settings, as opposed to one the organisation
 * policy, a restart or another device made. `reset` is "Reset settings":
 * every key went back to its default.
 */
export interface SettingsUserChange {
  keys: (keyof PersistedSettings)[];
  reset: boolean;
}

let userChangeListener: ((change: SettingsUserChange) => void) | null = null;

/** Called after each change the user makes (the sync store stamps and sends it). */
export function setSettingsUserChangeListener(listener: ((change: SettingsUserChange) => void) | null): void {
  userChangeListener = listener;
}

function userChanged(keys: (keyof PersistedSettings)[], reset = false): void {
  userChangeListener?.({ keys, reset });
}

/** The webmail calls the swipe action "mark as read" `markRead`. */
export const SWIPE_KEYS = ['swipeLeftAction', 'swipeRightAction'] as const;
const isSwipeKey = (key: string): boolean => (SWIPE_KEYS as readonly string[]).includes(key);

/** A setting's value under the webmail's name for it: what a settings file and the synced settings hold. */
export function toWebmailValue(key: string, value: unknown): unknown {
  return isSwipeKey(key) && value === 'read' ? 'markRead' : value;
}

/** The app's value for one the webmail, or the app itself, stored. */
function fromWebmailValue(key: string, value: unknown): unknown {
  if (key === 'activeThemeId') return appThemeId(value);
  return isSwipeKey(key) && value === 'markRead' ? 'read' : value;
}

export function toExportShape(state: PersistedSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of PERSIST_KEYS) {
    if (DEVICE_LOCAL_KEYS.has(k)) continue;
    out[SETTINGS_KEY_MAP[k] ?? k] = toWebmailValue(k, state[k]);
  }
  out.explicitSettings = state.explicitSettings.map((k) => SETTINGS_KEY_MAP[k as keyof PersistedSettings] ?? k);
  return out;
}

export function fromExportShape(input: Record<string, unknown>): Partial<PersistedSettings> {
  const reverse = new Map<string, keyof PersistedSettings>();
  for (const [rnKey, webKey] of Object.entries(SETTINGS_KEY_MAP)) {
    reverse.set(webKey as string, rnKey as keyof PersistedSettings);
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const rnKey = reverse.get(key) ?? (PERSIST_KEYS.includes(key as keyof PersistedSettings) ? (key as keyof PersistedSettings) : null);
    if (!rnKey || DEVICE_LOCAL_KEYS.has(rnKey)) continue;
    out[rnKey] = fromWebmailValue(rnKey, value);
  }
  if (Array.isArray(out.explicitSettings)) {
    // Files the app wrote earlier have its own names there.
    out.explicitSettings = out.explicitSettings.map((k: unknown) => (typeof k === 'string' ? reverse.get(k) ?? k : k));
  }
  return out as Partial<PersistedSettings>;
}

function stripDisplayName(email: string): string {
  // "Name <addr>" → addr, matching the webmail's trusted-sender normalisation.
  const trimmed = email.trim();
  const angleMatch = trimmed.match(/^(.+?)\s*<([^>]+)>$/);
  return (angleMatch ? angleMatch[2] : trimmed).toLowerCase().trim();
}

// Which signed-in account the identities belong to. Two servers can hand out
// the same JMAP account ids, so the server and login are part of it.
function identityScope(): string | null {
  try {
    return `${jmapClient.serverUrl ?? ''}|${jmapClient.username ?? ''}|${jmapClient.accountId}`;
  } catch {
    return null;
  }
}

let identitiesInFlight: { scope: string | null; promise: Promise<void> } | null = null;

// -- Organisation policy --------------------------------------------------
// The policy store hands over what the active account's webmail policy
// does to the settings (lib/org-policy settingsRulesFromPolicy); this store
// applies it: defaults for settings the user hasn't chosen, locks whatever
// they chose, and refuses a change to a locked setting.

let policyRules: SettingsRules = EMPTY_SETTINGS_RULES;
let lockedWriteListener: ((key: keyof PersistedSettings) => void) | null = null;

/** Settings a policy may set: plain values, the theme, and string-list defaults such as attachmentReminderKeywords. */
export function isPolicySettingKey(key: string): boolean {
  if (key === 'explicitSettings' || !Object.prototype.hasOwnProperty.call(DEFAULT_PERSISTED, key)) return false;
  if (key === 'activeThemeId' || key === 'attachmentReminderKeywords') return true;
  const type = typeof DEFAULT_PERSISTED[key as keyof PersistedSettings];
  return type === 'boolean' || type === 'number' || type === 'string';
}

const POLICY_BUILT_IN: Record<string, unknown> = Object.fromEntries(
  Object.entries(DEFAULT_PERSISTED).filter(([key]) => isPolicySettingKey(key)),
);

function isValidPolicyValue(key: string, value: unknown): boolean {
  if (key === 'activeThemeId') return value === null || (typeof value === 'string' && value.length > 0);
  const def = DEFAULT_PERSISTED[key as keyof PersistedSettings];
  if (Array.isArray(def)) {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
  }
  if (typeof value !== typeof def) return false;
  if (typeof value === 'number' && !Number.isFinite(value)) return false;
  const validator = VALIDATORS[key as keyof PersistedSettings];
  return validator ? validator(value) : true;
}

function policyContext(explicit: readonly string[]): PolicyPatchContext {
  return { builtIn: POLICY_BUILT_IN, explicit: new Set(explicit), isValid: isValidPolicyValue };
}

/**
 * Defaults an earlier version had, for the settings whose default changed
 * since. Versions before explicitSettings saved the whole snapshot, defaults
 * included, so a value equal to the old default was most likely never
 * picked: senderFavicons was on until sender domains stopped going to the
 * favicon service by default; the other three changed when the defaults were
 * aligned with the webmail (0.1.59).
 */
const LEGACY_DEFAULTS: Readonly<Partial<Record<keyof PersistedSettings, unknown>>> = {
  senderFavicons: true,
  includeGroupInUnified: false,
  autoSelectReplyIdentity: true,
  showBirthdayCalendar: true,
  unifiedCrossAccount: false,
};

function isLegacyDefault(source: Record<string, unknown>, key: string): boolean {
  return key in LEGACY_DEFAULTS && source[key] === LEGACY_DEFAULTS[key as keyof PersistedSettings];
}

/**
 * Settings from before explicitSettings existed: a value other than the
 * build default can only have come from the user, so it counts as chosen
 * (webmail legacyExplicitSettings). A value equal to that setting's old
 * default doesn't (webmail migrateNotificationSoundDefault).
 */
export function legacyExplicitSettings(source: Record<string, unknown>): string[] {
  return Object.keys(source).filter((key) => {
    if (!isPolicySettingKey(key) || source[key] === undefined || isLegacyDefault(source, key)) return false;
    const builtIn = POLICY_BUILT_IN[key];
    if (Array.isArray(builtIn) && Array.isArray(source[key])) {
      return source[key].length !== builtIn.length || source[key].some((v, i) => v !== builtIn[i]);
    }
    return source[key] !== builtIn;
  });
}

/**
 * Moves a setting still at its old default, in settings from before
 * explicitSettings existed, to the current default: the user never picked
 * it (webmail migrateNotificationSoundDefault, migrateTintListRowsDefault).
 */
export function migrateLegacyDefaults<T extends Record<string, unknown>>(source: T): T {
  const out: Record<string, unknown> = { ...source };
  for (const key of Object.keys(LEGACY_DEFAULTS)) {
    if (isLegacyDefault(out, key)) out[key] = DEFAULT_PERSISTED[key as keyof PersistedSettings];
  }
  return out as T;
}

export function isSettingSetByPolicy(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(policyRules.defaults, key) || isLockedSetting(policyRules, key);
}

/** Whether the organisation policy pins `key`, so the user can't change it. */
export function isSettingLockedByPolicy(key: string): boolean {
  return isLockedSetting(policyRules, key);
}

/** Called when a change to a locked setting was refused (the policy store shows a toast). */
export function setPolicyLockedWriteListener(listener: ((key: keyof PersistedSettings) => void) | null): void {
  lockedWriteListener = listener;
}

/** Test hook. */
export function resetPolicyRulesForTests(): void {
  policyRules = EMPTY_SETTINGS_RULES;
  lockedWriteListener = null;
}

/** What the current policy changes in `state`; empty without one. */
function currentPolicyPatch(state: PersistedSettings): Partial<PersistedSettings> {
  return policySettingsPatch(
    state as unknown as Record<string, unknown>,
    policyRules,
    policyContext(state.explicitSettings),
  ) as Partial<PersistedSettings>;
}

/**
 * A value another device stored for `key`, as this one would keep it, or
 * undefined when it can't: a value this version doesn't know, or one the
 * organisation doesn't allow here. Null stands for "none" where that is
 * what the setting starts as (no theme picked).
 */
export function acceptSyncedValue(key: keyof PersistedSettings, stored: unknown): unknown {
  const value = fromWebmailValue(key, stored);
  if (value === null) return DEFAULT_PERSISTED[key] === null ? null : undefined;
  const check = SYNCED_VALUE_CHECKS[key];
  if (check && !check(value)) return undefined;
  const adopted = adoptValue(key, value);
  if (adopted === undefined || !policyAllowsValue(key, adopted, policyRules)) return undefined;
  return adopted;
}

const isWebLink = (url: unknown): boolean => {
  if (typeof url !== 'string') return false;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
};

/**
 * Checks on top of VALIDATORS for values that arrive from another device
 * without the user picking them here: a sidebar app opens its link in the
 * system browser, so only web links; a theme this build has; a colour.
 */
const SYNCED_VALUE_CHECKS: Partial<Record<keyof PersistedSettings, (v: unknown) => boolean>> = {
  sidebarApps: (v) => Array.isArray(v) && v.every((app) => !!app && typeof app === 'object' && isWebLink((app as SidebarApp).url)),
  activeThemeId: (v) => BUILTIN_THEMES.some((theme) => theme.id === v),
  birthdayCalendarColor: (v) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v),
};

export const useSettingsStore = create<SettingsState>((set, get) => ({
  ...DEFAULT_PERSISTED,
  identities: [],
  identitiesFor: null,
  loading: false,
  error: null,
  hydrated: false,

  fetchIdentities: () => {
    const scope = identityScope();
    if (identitiesInFlight && identitiesInFlight.scope === scope) return identitiesInFlight.promise;
    let promise: Promise<void> | undefined;
    promise = (async () => {
      set({ loading: true, error: null });
      try {
        // The login's own identity first, so every "first identity" default
        // (quick reply, read receipts, unsubscribe) is the user's own address,
        // not the group's that Stalwart 1.x lists ahead of it.
        const identities = sortIdentities(await fetchIdentities(), jmapClient.username ?? '');
        // Signed in to another account meanwhile: these are not its identities.
        if (identityScope() !== scope) {
          set({ loading: false });
          return;
        }
        set({ identities, identitiesFor: scope, loading: false });
        if (identities.length > 0) {
          void writeCachedIdentities(getActiveIdentityLogin(), identities);
        }
      } catch (err) {
        set({ loading: false, error: err instanceof Error ? err.message : 'Failed to load identities' });
      } finally {
        if (identitiesInFlight?.promise === promise) identitiesInFlight = null;
      }
    })();
    identitiesInFlight = { scope, promise };
    return promise;
  },

  setFreshIdentities: (rawIdentities, localAccountId) => {
    const scope = identityScope();
    const identities = sortIdentities(rawIdentities, jmapClient.username ?? '');
    set({ identities, identitiesFor: scope });
    if (identities.length > 0) {
      void writeCachedIdentities(localAccountId ?? getActiveIdentityLogin(), identities);
    }
  },

  ensureIdentities: () => {
    const scope = identityScope();
    const held = get().identitiesFor;
    if (scope !== null && held === scope) return Promise.resolve();
    // Another account's identities must not stand in (the quick reply would
    // send through one this account does not have).
    if (held !== null && held !== scope) set({ identities: [], identitiesFor: null });
    return get().fetchIdentities();
  },

  hydrate: async () => {
    if (get().hydrated) return;
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedSettings>;
        let merged = mergeWithDefaults(parsed);
        if (!Array.isArray(parsed.explicitSettings)) {
          merged.explicitSettings = legacyExplicitSettings(merged as unknown as Record<string, unknown>);
          merged = migrateLegacyDefaults(merged as unknown as Record<string, unknown>) as unknown as PersistedSettings;
        }
        // The policy may have arrived (from its cache) before the settings.
        const patch = currentPolicyPatch(merged);
        set({ ...merged, ...patch, hydrated: true });
        if (Object.keys(patch).length > 0) persist(snapshot(get()));
        return;
      }
    } catch (err) {
      console.warn('[settings-store] hydrate failed', err);
    }
    const patch = currentPolicyPatch(snapshot(get()));
    set({ ...patch, hydrated: true });
    if (Object.keys(patch).length > 0) persist(snapshot(get()));
  },

  updateSetting: (key, value) => {
    const current = get()[key];
    if (value !== current && (isLockedSetting(policyRules, key) || !policyAllowsValue(key, value, policyRules))) {
      lockedWriteListener?.(key);
      return;
    }
    // The user chose this value, so an organisation default no longer replaces it.
    const explicit = get().explicitSettings;
    const mark = isPolicySettingKey(key) && !explicit.includes(key);
    set({ [key]: value, ...(mark ? { explicitSettings: [...explicit, key] } : {}) } as Partial<SettingsState>);
    persist(snapshot(get()));
    if (value !== current || mark) userChanged([key]);
  },

  applySyncedSettings: (values, resets) => {
    const state = snapshot(get());
    const explicit = new Set(state.explicitSettings);
    const next: Record<string, unknown> = { ...state };
    for (const [key, value] of Object.entries(values)) {
      next[key] = value;
      if (isPolicySettingKey(key)) explicit.add(key);
    }
    for (const key of resets) {
      next[key] = DEFAULT_PERSISTED[key];
      explicit.delete(key);
    }
    next.explicitSettings = [...explicit];
    const merged = next as unknown as PersistedSettings;
    set({ ...merged, ...currentPolicyPatch(merged) });
    persist(snapshot(get()));
  },

  applyPolicyRules: (rules) => {
    const previous = policyRules;
    policyRules = rules;
    const state = snapshot(get());
    const released = policyReleasePatch(
      state as unknown as Record<string, unknown>,
      previous,
      rules,
      policyContext(state.explicitSettings),
    ) as Partial<PersistedSettings>;
    const patch = { ...released, ...currentPolicyPatch({ ...state, ...released }) };
    if (Object.keys(patch).length === 0) return;
    set(patch as Partial<SettingsState>);
    // Before the stored settings were read, writing would replace them;
    // hydrate applies the rules again.
    if (get().hydrated) persist(snapshot(get()));
  },

  forgetPreferredIdentities: async (jmapAccountIds) => {
    // Written before the settings were read, the defaults would replace them.
    await get().hydrate();
    const current = get().preferredIdentityIds;
    if (!jmapAccountIds.some((id) => id in current)) return;
    const next = { ...current };
    for (const id of jmapAccountIds) delete next[id];
    get().updateSetting('preferredIdentityIds', next);
  },

  setExternalContentPolicy: (policy) => get().updateSetting('externalContentPolicy', policy),
  setSenderFavicons: (enabled) => get().updateSetting('senderFavicons', enabled),
  setGroupContactsByLetter: (enabled) => get().updateSetting('groupContactsByLetter', enabled),
  setTheme: (theme) => get().updateSetting('theme', theme),
  setFontSize: (fontSize) => get().updateSetting('fontSize', fontSize),
  setMobileFontSize: (mobileFontSize) => get().updateSetting('mobileFontSize', mobileFontSize),
  setDensity: (density) => get().updateSetting('density', density),
  setWidgetOpacityOverride: (widgetName, opacity) => {
    const next = { ...get().widgetOpacities };
    if (opacity === null) {
      if (!(widgetName in next)) return;
      delete next[widgetName];
    } else {
      if (next[widgetName] === opacity) return;
      next[widgetName] = opacity;
    }
    get().updateSetting('widgetOpacities', next);
  },
  setShowToolbarLabels: (enabled) => get().updateSetting('showToolbarLabels', enabled),
  setAnimationsEnabled: (enabled) => get().updateSetting('animationsEnabled', enabled),
  setEmailAlwaysLightMode: (enabled) => get().updateSetting('emailAlwaysLightMode', enabled),
  setAutoSelectReplyIdentity: (enabled) => get().updateSetting('autoSelectReplyIdentity', enabled),
  setAttachmentReminderEnabled: (enabled) => get().updateSetting('attachmentReminderEnabled', enabled),
  setAttachmentReminderKeywords: (keywords) => get().updateSetting('attachmentReminderKeywords', keywords),
  setSwipeLeftAction: (action) => get().updateSetting('swipeLeftAction', action),
  setSwipeRightAction: (action) => get().updateSetting('swipeRightAction', action),
  setSwipeMode: (mode) => get().updateSetting('swipeMode', mode),
  setArchiveMode: (mode) => get().updateSetting('archiveMode', mode),

  addTrustedSender: (email) => {
    const normalized = stripDisplayName(email);
    if (!normalized) return;
    const current = get().trustedSenders;
    if (current.includes(normalized)) return;
    set({ trustedSenders: [...current, normalized] });
    persist(snapshot(get()));
  },

  removeTrustedSender: (email) => {
    const normalized = stripDisplayName(email);
    set({ trustedSenders: get().trustedSenders.filter((e) => e !== normalized) });
    persist(snapshot(get()));
  },

  isSenderTrusted: (email) => {
    const normalized = stripDisplayName(email);
    return get().trustedSenders.includes(normalized);
  },

  setSharedCalendarColor: (key, color) => {
    set({ sharedCalendarColors: { ...get().sharedCalendarColors, [key]: color } });
    persist(snapshot(get()));
  },

  removeSharedCalendarColor: (key) => {
    const { [key]: _removed, ...rest } = get().sharedCalendarColors;
    set({ sharedCalendarColors: rest });
    persist(snapshot(get()));
  },

  addSidebarApp: (app) => {
    const id = `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    set({ sidebarApps: [...get().sidebarApps, { ...app, id }] });
    persist(snapshot(get()));
    userChanged(['sidebarApps']);
  },

  updateSidebarApp: (id, updates) => {
    set({
      sidebarApps: get().sidebarApps.map((a) => (a.id === id ? { ...a, ...updates } : a)),
    });
    persist(snapshot(get()));
    userChanged(['sidebarApps']);
  },

  removeSidebarApp: (id) => {
    set({ sidebarApps: get().sidebarApps.filter((a) => a.id !== id) });
    persist(snapshot(get()));
    userChanged(['sidebarApps']);
  },

  reorderSidebarApps: (apps) => {
    set({ sidebarApps: apps });
    persist(snapshot(get()));
    userChanged(['sidebarApps']);
  },

  resetToDefaults: () => {
    // Whether and where the settings sync stays as it is: a reset on a
    // device that keeps its settings to itself must not start sending them.
    const { settingsSyncEnabled, settingsSyncAccountId } = get();
    set({ ...DEFAULT_PERSISTED, explicitSettings: [], settingsSyncEnabled, settingsSyncAccountId });
    // The defaults here are the organisation's, then the build's.
    set(currentPolicyPatch(snapshot(get())) as Partial<SettingsState>);
    persist(snapshot(get()));
    userChanged([...PERSIST_KEYS], true);
  },

  resetSettings: (keys) => {
    const own = keys.filter((key) => Object.prototype.hasOwnProperty.call(DEFAULT_PERSISTED, key) && !isLockedSetting(policyRules, key));
    if (own.length === 0) return;
    const dropped = new Set<string>(own);
    set({
      ...Object.fromEntries(own.map((key) => [key, DEFAULT_PERSISTED[key]])),
      explicitSettings: get().explicitSettings.filter((key) => !dropped.has(key)),
    } as Partial<SettingsState>);
    set(currentPolicyPatch(snapshot(get())) as Partial<SettingsState>);
    persist(snapshot(get()));
    userChanged(own, true);
  },

  exportSettings: () => JSON.stringify(toExportShape(snapshot(get())), null, 2),

  importSettings: (json) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    let incoming = fromExportShape(parsed as Record<string, unknown>);
    // A value the app does not know leaves the setting as it is.
    const refused = new Set<string>();
    for (const key of Object.keys(incoming) as (keyof PersistedSettings)[]) {
      if (key === 'explicitSettings' || adoptValue(key, incoming[key]) !== undefined) continue;
      if (incoming[key] === null && DEFAULT_PERSISTED[key] === null) continue;
      refused.add(key);
      delete incoming[key];
    }
    // A file without explicitSettings (older clients): what it sets to
    // something other than the default was chosen, and what is still at an
    // old default moves to the current one.
    const legacy = !Array.isArray(incoming.explicitSettings);
    const chosen = !legacy
      ? (incoming.explicitSettings as unknown[]).filter((key): key is string => typeof key === 'string' && !refused.has(key))
      : legacyExplicitSettings(incoming as Record<string, unknown>);
    if (legacy) incoming = migrateLegacyDefaults(incoming as Record<string, unknown>) as typeof incoming;
    // Validate against the current state so keys absent from the file keep
    // their value instead of snapping back to the default.
    const merged = mergeWithDefaults({
      ...snapshot(get()),
      ...incoming,
      explicitSettings: [...new Set([...get().explicitSettings, ...chosen])],
    });
    // Locks hold over an imported file too.
    set({ ...merged, ...currentPolicyPatch(merged) });
    persist(snapshot(get()));
    userChanged(Object.keys(incoming).filter((key) => key !== 'explicitSettings') as (keyof PersistedSettings)[]);
    return true;
  },

  reset: () => set({
    identities: [],
    identitiesFor: null,
    loading: false,
    error: null,
  }),
}));
