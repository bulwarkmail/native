// The data every home-screen widget renders from. The app (or the headless
// widget task) fetches it from the server, stores it in AsyncStorage and asks
// the launcher to redraw; layouts only ever read this object, so a widget can
// draw without the network and without the React tree.
//
// Times are epoch milliseconds. Views that depend on "now" (what's next,
// what's overdue, free time) are derived at render time in ./derive.ts so a
// snapshot stays correct as the day moves on.

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { FirstDayOfWeek } from '../stores/settings-store';

export const SNAPSHOT_KEY = 'widgets:snapshot:v1';

export interface MailItem {
  id: string;
  threadId: string;
  /** Signed-in account (app registry id) the message belongs to. */
  accountId: string;
  /** JMAP account owning the message when it is not the user's own. */
  jmapAccountId?: string;
  fromName: string;
  fromEmail: string;
  initials: string;
  /** Avatar colour, `#rrggbb`. */
  color: string;
  subject: string;
  preview: string;
  receivedAt: number;
  unread: boolean;
  starred: boolean;
  hasAttachment: boolean;
  /** Messages in the thread; 1 when unknown. */
  threadSize: number;
}

export interface FolderCount {
  role: 'inbox' | 'drafts' | 'sent' | 'archive' | 'junk' | 'trash' | 'scheduled';
  name: string;
  unread: number;
  total: number;
}

export interface AccountSummary {
  id: string;
  label: string;
  color: string;
  unread: number;
}

export interface ScheduledItem {
  id: string;
  to: string;
  subject: string;
  sendAt: number;
}

export interface Person {
  name: string;
  email: string;
  initials: string;
  color: string;
  unread: number;
  lastAt: number;
}

export interface TagCount {
  keyword: string;
  name: string;
  color: string;
  unread: number;
  total: number;
  latestFrom?: string;
  latestAt?: number;
}

export interface AttachmentGroup {
  emailId: string;
  /** Absent in snapshots stored before it was kept. */
  threadId?: string;
  accountId: string;
  fromName: string;
  receivedAt: number;
  files: Array<{ name: string; type: string }>;
}

export interface EventParticipant {
  name: string;
  email: string;
  initials: string;
  color: string;
}

/** Times are display dates, see WidgetSnapshot.calendarTimeZone. */
export interface EventItem {
  /** Store id (occurrence-specific for a recurring series). */
  id: string;
  /** Server id of the stored event, for deep links. */
  serverId: string;
  /** Signed-in account (app registry id) the event was loaded for. */
  accountId?: string;
  jmapAccountId?: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  color: string;
  calendarName: string;
  location?: string;
  videoUrl?: string;
  videoName?: string;
  participants: EventParticipant[];
  /** The user's own participation status when they are invited. */
  myStatus?: 'needs-action' | 'accepted' | 'tentative' | 'declined';
  organizerName?: string;
  /** Shown as free: it takes no time out of the day. */
  free?: boolean;
}

export interface Invitation extends EventItem {
  /** Participant id of the user in the event, for the RSVP call. */
  participantId: string;
}

export interface Birthday {
  name: string;
  email?: string;
  initials: string;
  color: string;
  /** Next occurrence, local midnight. */
  date: number;
}

export interface TaskItem {
  id: string;
  /** Raw JMAP id, for CalendarEvent/set. */
  serverId: string;
  /** Signed-in account (app registry id) the task was loaded for. */
  accountId?: string;
  jmapAccountId?: string;
  title: string;
  /** A display date, see WidgetSnapshot.calendarTimeZone. */
  due?: number;
  /** The due as the server stores it, else the start: which occurrence of a repeating task this is. */
  occurrence?: string;
  /** false for date-only due dates. */
  dueHasTime: boolean;
  done: boolean;
  calendarName: string;
  color: string;
}

export interface FileItem {
  id: string;
  name: string;
  isFolder: boolean;
  size: number;
  modified: number;
  type: string;
}

export interface VacationState {
  enabled: boolean;
  from?: number;
  to?: number;
  subject?: string;
}

export interface QuotaState {
  used: number;
  limit: number;
}

/** Avatar pictures (./avatar-images.ts): contact photos by address, sender logos by domain, as data URIs. */
export interface AvatarImages {
  photos: Record<string, string>;
  favicons: Record<string, string>;
}

/** Told on the widget when a button's change did not reach the server. */
export interface ActionNotice {
  action: 'archive' | 'trash' | 'markRead' | 'rsvp' | 'toggleTask';
  /** Subject, event or task title the change was about. */
  label: string;
  at: number;
  /** The tap that failed, repeated when the notice is tapped. */
  retry: Record<string, unknown>;
}

export interface WidgetSnapshot {
  version: 1;
  generatedAt: number;
  /**
   * When calendar, tasks, files and scheduled mail were last loaded. Those
   * need the running app (see build.ts); 0 until it has run once.
   */
  appDataAt: number;
  /** False when no account is signed in; widgets then ask the user to sign in. */
  signedIn: boolean;
  /** The app's theme preference; 'system' lets each widget follow the launcher. */
  theme: 'light' | 'dark' | 'system';
  /** Global widget background opacity percentage (0–100, #204). */
  widgetOpacity?: number;
  /** Per-widget background opacity overrides keyed by widget name (#204). */
  widgetOpacities?: Record<string, number>;
  /** Resolved app language (for date names). */
  locale: string;
  hour12: boolean;
  /** The calendar's own 12-hour or 24-hour setting; absent in snapshots stored before it was kept. */
  calendarHour12?: boolean;
  /** First day of the week, 0 = Sunday, 1 = Monday, 6 = Saturday. */
  weekStart: FirstDayOfWeek;
  /**
   * The calendar's time zone while it is not the phone's: event and task
   * times are display dates in it (lib/calendar-timezone), and are compared
   * with calendarNow (./derive.ts), not with the clock.
   */
  calendarTimeZone?: string;
  accounts: AccountSummary[];
  /** The signed-in account the single-account widgets show. */
  activeAccountId: string | null;
  /**
   * False when the active account's organisation turned archiving off
   * (policy archiveActionEnabled); absent counts as on.
   */
  archiveEnabled?: boolean;
  mail: {
    folders: FolderCount[];
    inbox: MailItem[];
    unified: MailItem[];
    starred: MailItem[];
    starredCount: number;
    drafts: MailItem[];
    draftCount: number;
    scheduled: ScheduledItem[];
    /** Changes made offline that have not reached the server yet. */
    pendingChanges: number;
    favourites: Person[];
    recentSearches: string[];
    tags: TagCount[];
    attachments: AttachmentGroup[];
  };
  calendar: {
    supported: boolean;
    /** Events from the start of the current month through five weeks ahead. */
    events: EventItem[];
    invitations: Invitation[];
    birthdays: Birthday[];
  };
  tasks: {
    supported: boolean;
    /** Sorted as the widgets list them; the rest is counted in `more`. */
    items: TaskItem[];
    /** Tasks left out of `items`; absent when all are in it. */
    more?: { open: number; done: number };
  };
  files: { supported: boolean; items: FileItem[] };
  vacation: VacationState | null;
  quota: QuotaState | null;
  /** Absent in snapshots stored before avatars had pictures. */
  images?: AvatarImages;
  /**
   * Only in what the widgets draw, never stored: the last button change the
   * server did not take (./state.ts).
   */
  notice?: ActionNotice | null;
}

export function emptySnapshot(): WidgetSnapshot {
  return {
    version: 1,
    generatedAt: 0,
    appDataAt: 0,
    signedIn: false,
    theme: 'system',
    locale: 'en',
    hour12: false,
    weekStart: 1,
    accounts: [],
    activeAccountId: null,
    mail: {
      folders: [],
      inbox: [],
      unified: [],
      starred: [],
      starredCount: 0,
      drafts: [],
      draftCount: 0,
      scheduled: [],
      pendingChanges: 0,
      favourites: [],
      recentSearches: [],
      tags: [],
      attachments: [],
    },
    calendar: { supported: false, events: [], invitations: [], birthdays: [] },
    tasks: { supported: false, items: [] },
    files: { supported: false, items: [] },
    vacation: null,
    quota: null,
  };
}

export async function loadSnapshot(): Promise<WidgetSnapshot | null> {
  try {
    const raw = await AsyncStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as WidgetSnapshot;
    return parsed?.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

export async function saveSnapshot(snapshot: WidgetSnapshot): Promise<void> {
  await AsyncStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
}

export async function clearSnapshot(): Promise<void> {
  await AsyncStorage.removeItem(SNAPSHOT_KEY);
}
