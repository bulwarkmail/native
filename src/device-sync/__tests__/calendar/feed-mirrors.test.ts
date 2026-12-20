import { describe, expect, it } from 'vitest';
import { CalendarAccess, Calendars } from '../../android-columns';
import { calendarPlanner } from '../../calendar/planner';
import { contactsPlanner } from '../../contacts/planner';
import { CALENDAR_AUTHORITY } from '../../types';
import { mergeFeedMirrorIds, parseFeedMirrorIds } from '../../../lib/calendar-feed-mirrors';
import { createHarness } from '../engine/harness';

function realHarness() {
  const h = createHarness();
  h.deps.planners = { contacts: contactsPlanner, calendar: calendarPlanner };
  return h;
}

function calendarRow(h: ReturnType<typeof createHarness>, calendarId: string) {
  return h.device.rows('calendars').find((r) => r._sync_id === `a/${calendarId}`);
}

describe('remote feed mirrors and per-calendar read-only (#211)', () => {
  it('parses and merges mirror calendar ids consistently with webmail', () => {
    expect(parseFeedMirrorIds({ ids: ['b', ' a ', '', 'b'] })).toEqual(['a', 'b']);
    expect(parseFeedMirrorIds(['z', 'y'])).toEqual(['y', 'z']);
    expect(mergeFeedMirrorIds(['a', 'b'], ['c', 'b'], ['a'])).toEqual(['b', 'c']);
  });

  it('marks calendars from remoteFeedMirrors as read-only subscription mirrors', async () => {
    const h = realHarness();
    const webmailFeed = h.server.addCalendar('a', { name: 'Webmail ICS', myRights: { mayReadItems: true, mayWriteAll: true } });
    h.deps.remoteFeedMirrors = async () => [{ jmapAccountId: 'a', calendarId: webmailFeed }];

    await h.run(CALENDAR_AUTHORITY);

    const row = calendarRow(h, webmailFeed);
    expect(row?.[Calendars.CALENDAR_ACCESS_LEVEL]).toBe(CalendarAccess.READ);
    expect(JSON.parse(String(row?.[Calendars.CAL_SYNC3]))).toEqual({ readOnly: 'subscription' });
    expect(calendarRow(h, h.calendar)?.[Calendars.CALENDAR_ACCESS_LEVEL]).toBe(CalendarAccess.OWNER);
  });

  it('marks user-flagged readOnlyCalendars as read-only and skips local uploads', async () => {
    const h = realHarness();
    const locked = h.server.addCalendar('a', { name: 'Team mirror', myRights: { mayReadItems: true, mayWriteAll: true } });
    h.prefs.readOnlyCalendars = { [`a/${locked}`]: true };

    await h.run(CALENDAR_AUTHORITY);

    const row = calendarRow(h, locked);
    expect(row?.[Calendars.CALENDAR_ACCESS_LEVEL]).toBe(CalendarAccess.READ);
    expect(JSON.parse(String(row?.[Calendars.CAL_SYNC3]))).toEqual({ readOnly: 'subscription' });

    const beforeCount = h.server.all('CalendarEvent', 'a').length;
    h.device.user.insertEvent(Number(row!._id), {
      title: 'Local edit that must not upload',
      dtstart: Date.UTC(2026, 8, 28, 12),
      dtend: Date.UTC(2026, 8, 28, 13),
      eventTimezone: 'UTC',
    });
    h.clock.now += 2 * 3_600_000;
    await h.run(CALENDAR_AUTHORITY);
    expect(h.server.all('CalendarEvent', 'a').length).toBe(beforeCount);
  });
});
