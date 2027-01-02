import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api/jmap-client', () => ({
  jmapClient: { accountId: 'me', request: vi.fn(), getMaxObjectsInGet: () => 500, getMaxObjectsInSet: () => 500 },
}));

import { batchCreateEvents, createEvent, getEvents, parseCalendarBlob, updateEvent } from '../../api/calendar';
import { jmapClient } from '../../api/jmap-client';
import type { CalendarEvent } from '../../api/types';
import { useSettingsStore } from '../../stores/settings-store';
import { getEventEditability } from '../calendar-editability';
import { eventToICS } from '../calendar-ics-export';
import { getInvitationMethod } from '../calendar-invitation';
import { buildParticipantMap, getParticipantList, isOrganizer, participantsAskedAgain } from '../calendar-participants';
import { readParticipantRoles, writeParticipantRoles } from '../calendar-participant-roles';
import { applyOverridePatch } from '../recurrence-instances';

/*
 * Port of the webmail's lib/__tests__/calendar-participant-roles.test.ts.
 * Stalwart 1.4 gives a participant one `role` and `isOwner`, where 1.3 and
 * older give `roles`. The answers below are what 1.3.2 and 1.4.0 returned for
 * the same iCalendar files on 2026-12-28.
 */

type Fields = Record<string, unknown>;
const person = (address: string, fields: Fields = {}) => ({ '@type': 'Participant', calendarAddress: `mailto:${address}`, ...fields });
const event = (participants: Record<string, Fields>, fields: Fields = {}) => ({
  '@type': 'Event', id: 'e1', uid: 'u1', title: 'Meeting', start: '2027-02-01T10:00:00', timeZone: 'Europe/Berlin', duration: 'PT1H',
  calendarIds: { cal1: true }, participants, ...fields,
}) as unknown as CalendarEvent;
const BOSS = { organizerCalendarAddress: 'mailto:boss@ext.test' };
const rolesOf = (e: Partial<CalendarEvent>) => Object.fromEntries(Object.entries(e.participants ?? {}).map(([id, p]) => [id, p.roles]));

const OLD = event({
  plain: person('plain@ext.test'), req: person('req@ext.test', { roles: { required: true } }), opt: person('opt@ext.test', { roles: { optional: true } }),
  chair: person('chair@ext.test', { roles: { chair: true } }), info: person('info@ext.test', { roles: { informational: true } }),
  boss: person('boss@ext.test', { roles: { required: true, owner: true }, participationStatus: 'accepted' }),
}, BOSS);
const NEW = event({
  plain: person('plain@ext.test'), req: person('req@ext.test', { role: 'required' }), opt: person('opt@ext.test', { role: 'optional' }),
  chair: person('chair@ext.test', { role: 'chair' }), info: person('info@ext.test', { role: 'informational' }),
  boss: person('boss@ext.test', { role: 'required', isOwner: true, participationStatus: 'accepted' }),
}, BOSS);

const request = vi.mocked(jmapClient.request);

beforeEach(() => {
  request.mockReset();
  // In UTC no time zone check rides along (calendar-time-zone.test.ts covers that).
  useSettingsStore.setState({ calendarTimeZone: 'UTC' });
});

describe('reading participants of either form', () => {
  it('gives the same roles for both', () => {
    expect(rolesOf(readParticipantRoles(NEW))).toEqual(rolesOf(OLD));
    expect(readParticipantRoles(OLD).participants).toBe(OLD.participants);
  });

  it('goes by role when roles still say something older', () => {
    // A CalDAV client changed ROLE of an attendee Bulwark had written.
    const read = readParticipantRoles(event({ a: person('a@ext.test', { role: 'required', roles: { attendee: true, optional: true } }) }, BOSS));
    expect(read.participants?.a.roles).toEqual({ required: true, attendee: true });
  });

  it('takes an event without an organizer address from its owner', () => {
    const read = readParticipantRoles(event({ me: person('me@example.org', { isOwner: true }), a: person('a@ext.test', { role: 'required' }) }));
    expect(isOrganizer(read, ['me@example.org'])).toBe(true);
    expect(getParticipantList(read).map((p) => p.isOrganizer)).toEqual([true, false]);
  });

  it('reads the change of one date in either form', () => {
    const series = readParticipantRoles(event({ a: person('a@ext.test', { role: 'optional' }), b: person('b@ext.test', { role: 'required' }) }, BOSS));
    const occurrence = applyOverridePatch(series, { 'participants/a/role': null, 'participants/b/role': 'optional' });
    expect(rolesOf(occurrence)).toEqual({ a: { required: true }, b: { optional: true } });
    expect(applyOverridePatch(series, { 'participants/gone/role': null }).participants).not.toHaveProperty('gone');
    const older = applyOverridePatch(OLD, { 'participants/opt/roles': null, 'participants/req/roles': { optional: true } });
    expect(older.participants?.opt.roles).toBeUndefined();
    expect(older.participants?.req.roles).toEqual({ optional: true });
  });
});

/*
 * A CalDAV client made the optional guest required and left what the server had
 * stored for Bulwark. The order of the members is the servers' own.
 */
describe('fields the server only stores', () => {
  const after = (roles: Fields, mark: Fields) => event({ boss: person('boss@ext.test', mark), a: person('a@ext.test', roles) }, BOSS);

  it('are not believed on 1.0 to 1.3', () => {
    const read = readParticipantRoles(after({ roles: { required: true, attendee: true }, role: 'optional' }, { roles: { owner: true }, isOwner: true }), 'server');
    expect(read.participants?.a.roles).toEqual({ required: true, attendee: true });
    expect(readParticipantRoles(after({ role: 'optional' }, { roles: { owner: true }, isOwner: true })).participants?.a.roles).toBeUndefined();
    expect(readParticipantRoles(read, 'server')).toEqual(read);
  });

  it('are not believed on 1.4', () => {
    const read = readParticipantRoles(after({ role: 'required', roles: { attendee: true, optional: true } }, { isOwner: true, roles: { owner: true } }), 'server');
    expect(read.participants?.a.roles).toEqual({ required: true, attendee: true });
    expect(readParticipantRoles(read, 'server')).toEqual(read);
  });

  it('do not keep a new organizer from changing their event on 1.3', () => {
    const read = readParticipantRoles(event({
      before: person('before@ext.test', { isOwner: true }), boss: person('boss@ext.test', { roles: { owner: true } }),
    }, BOSS), 'server');
    const context = { calendarsById: new Map([['cal1', { myRights: { mayWriteOwn: true } as never }]]), userCalendarAddresses: ['boss@ext.test'], isSubscriptionCalendar: () => false };
    expect(getEventEditability(read, context)).toBe('editable');
  });
});

/*
 * Who may only answer in a calendar may send all participants of a date, but
 * 1.3.2 and 1.4.0 refuse it with anything changed on the others.
 */
describe('a change to an event the server gave', () => {
  const raw = (form: 'old' | 'new') => ({
    boss: person('boss@ext.test', form === 'old' ? { roles: { chair: true, owner: true } } : { role: 'chair', isOwner: true }),
    opt: person('opt@ext.test', form === 'old' ? { roles: { optional: true } } : { role: 'optional' }),
    plain: person('plain@ext.test'),
    me: person('me@example.org', { ...(form === 'old' ? { roles: { required: true } } : { role: 'required' }), participationStatus: 'needs-action' }),
  });

  it.each(['old', 'new'] as const)('sends everybody whose roles stay as they came, %s form', (form) => {
    const read = readParticipantRoles(event(raw(form), BOSS), 'server');
    const again = readParticipantRoles(read);
    for (const { participants } of [read, again]) {
      const patch: Record<string, unknown> = { participants: { ...participants, me: { ...participants!.me, participationStatus: 'accepted' } } };
      writeParticipantRoles(patch, true);
      expect(patch.participants).toEqual({ ...raw(form), me: { ...raw(form).me, participationStatus: 'accepted' } });
    }
  });

  it('gives both forms to whoever got other roles, and to everybody in a new event', () => {
    const { participants } = readParticipantRoles(event(raw('new'), BOSS), 'server');
    const changed: Record<string, unknown> = { participants: { ...participants, opt: { ...participants!.opt, roles: { attendee: true } } } };
    writeParticipantRoles(changed, true);
    expect(changed.participants).toMatchObject({ opt: { roles: { attendee: true } }, me: raw('new').me });
    expect((changed.participants as Record<string, Fields>).opt).not.toHaveProperty('role');
    const created: Record<string, unknown> = { participants };
    writeParticipantRoles(created);
    expect(created.participants).toMatchObject({ opt: { roles: { optional: true }, role: 'optional' }, boss: { roles: { chair: true, owner: true }, role: 'chair', isOwner: true } });
  });

  it('gives back nothing a file said', () => {
    const { participants } = readParticipantRoles(event({ ...raw('new'), me: person('me@example.org', { role: 'required', isOwner: true }) }, BOSS), 'file');
    const patch: Record<string, unknown> = { participants };
    writeParticipantRoles(patch, true);
    expect((patch.participants as Record<string, Fields>).me).not.toHaveProperty('isOwner');
  });
});

describe('writing participants', () => {
  it('sends both forms, in overrides too', () => {
    const attendee = person('a@ext.test', { roles: { attendee: true, optional: true } });
    const patch: Record<string, unknown> = {
      participants: { me: person('me@example.org', { roles: { owner: true } }), a: attendee, b: person('b@ext.test', { roles: { attendee: true } }) },
      recurrenceOverrides: { '2027-02-02T10:00:00': { participants: { a: attendee } } },
      'recurrenceOverrides/2027-02-03T10:00:00': { 'participants/a': attendee },
    };
    writeParticipantRoles(patch);
    const optional = { roles: { attendee: true, optional: true }, role: 'optional' };
    expect(patch).toMatchObject({
      participants: { me: { roles: { owner: true }, isOwner: true }, a: optional, b: { roles: { attendee: true } } },
      recurrenceOverrides: { '2027-02-02T10:00:00': { participants: { a: optional } } },
      'recurrenceOverrides/2027-02-03T10:00:00': { 'participants/a': optional },
    });
    expect((patch.participants as Record<string, Fields>).me).not.toHaveProperty('role');
    expect((patch.participants as Record<string, Fields>).b).not.toHaveProperty('role');
    expect(attendee).not.toHaveProperty('role');
  });

  it('sends both for a new event, an import and a change', async () => {
    const sent: Fields[] = [];
    request.mockImplementation(async (calls) => {
      const [method, args, id] = calls[0] as [string, Fields, string];
      sent.push(...Object.values((args.create ?? args.update) as Record<string, Fields>));
      const created = args.create && Object.fromEntries(Object.keys(args.create).map((key) => [key, { id: 'e1' }]));
      return { methodResponses: [[method, { created, updated: { e1: null } }, id]] } as never;
    });
    const { participants } = event({ a: person('a@ext.test', { roles: { attendee: true, optional: true } }) });
    await createEvent({ uid: 'u1', participants }, 'cal1');
    await batchCreateEvents([{ uid: 'u1', participants }], 'cal1');
    await updateEvent('e1', { participants });
    expect(sent.map((e) => (e.participants as Record<string, Fields>).a)).toEqual(Array(3).fill({ ...participants!.a, role: 'optional' }));
  });

  it('sends people back as the server gave them after a read', async () => {
    const raw = { me: person('me@example.org', { role: 'required', participationStatus: 'needs-action' }), opt: person('opt@ext.test', { role: 'optional' }) };
    request.mockImplementation(async (calls) => ({
      methodResponses: calls.map(([method, args, id]) => [method, method === 'CalendarEvent/get'
        ? { list: (args.properties as string[]).includes('participants') ? [event(raw, BOSS)] : [] }
        : { updated: { e1: null } }, id]),
    }) as never);
    const [read] = await getEvents(['e1']);
    expect(rolesOf(read)).toEqual({ me: { required: true }, opt: { optional: true } });
    await updateEvent('e1', { participants: { ...read.participants, me: { ...read.participants!.me, participationStatus: 'accepted' } } });
    expect(request.mock.calls.at(-1)![0][0][1]).toMatchObject({ update: { e1: { participants: { ...raw, me: { ...raw.me, participationStatus: 'accepted' } } } } });
    expect((request.mock.calls.at(-1)![0][0][1] as Fields & { update: Record<string, Fields> }).update.e1.participants).not.toHaveProperty('opt.roles');
  });

  // On 1.3 an attendee without `required` in roles loses ROLE=REQ-PARTICIPANT.
  it('keeps a role another client spelled out, edit after edit', () => {
    let guest: Fields = person('a@ext.test', { roles: { required: true, attendee: true } });
    for (let edit = 0; edit < 2; edit += 1) {
      const patch: Record<string, unknown> = { participants: readParticipantRoles(event({ a: guest }, BOSS)).participants };
      writeParticipantRoles(patch);
      guest = (patch.participants as Record<string, Fields>).a;
      expect(guest).toMatchObject({ roles: { required: true, attendee: true }, role: 'required' });
    }
  });

  // Any changed ATTENDEE line mails all guests on Stalwart (seen on 1.4.0, 2026-12-28).
  describe('a save in the editor', () => {
    const GIVEN = {
      boss: person('boss@ext.test', { role: 'chair', isOwner: true, participationStatus: 'accepted' }),
      stated: person('stated@ext.test', { role: 'required', roles: { attendee: true } }), opt: person('opt@ext.test', { role: 'optional' }),
      plain: person('plain@ext.test'), chair: person('chair@ext.test', { role: 'chair' }),
      // Written by an app that knew `roles` only: optional in the stored form alone.
      old: person('old@ext.test', { roles: { attendee: true, optional: true } }),
    };
    const save = (added: string[] = []) => {
      const { participants } = readParticipantRoles(event(GIVEN, BOSS), 'server');
      const attendees = [...Object.keys(GIVEN).filter((id) => id !== 'boss'), ...added].map((id) => ({ name: '', email: `${id}@ext.test` }));
      const patch: Record<string, unknown> = { participants: buildParticipantMap({ name: '', email: 'boss@ext.test' }, attendees, participants) };
      writeParticipantRoles(patch, true);
      return patch.participants as Record<string, Fields>;
    };

    it('sends everybody back as they came when nobody was touched', () => {
      expect(save()).toEqual(GIVEN);
    });

    it('sends the others back as they came next to somebody new', () => {
      const { boss, stated, opt, plain, chair, old, ...added } = save(['new']);
      expect({ boss, stated, opt, plain, chair, old }).toEqual(GIVEN);
      expect(Object.values(added)).toEqual([expect.objectContaining({ calendarAddress: 'mailto:new@ext.test', roles: { attendee: true } })]);
      expect(Object.values(added)[0]).not.toHaveProperty('role');
    });

    describe.each([['an update', true], ['a new event', false]])('of %s', (_label, update) => {
      const written = (guest: Fields, boss: Fields = GIVEN.boss) => {
        const { participants } = readParticipantRoles(event({ boss, g: person('g@ext.test', guest) }, BOSS), 'server');
        const patch: Record<string, unknown> = { participants: buildParticipantMap({ name: '', email: 'boss@ext.test' }, [{ name: '', email: 'g@ext.test' }], participants) };
        writeParticipantRoles(patch, update);
        return patch.participants as Record<string, Fields>;
      };

      it.each([
        ['isOwner', { isOwner: true }, GIVEN.boss],
        ['isOwner next to roles', { isOwner: true, roles: { attendee: true } }, GIVEN.boss],
        ['roles.owner', { roles: { owner: true, attendee: true } }, GIVEN.boss],
        // Up to 1.3 such a mark only lies there, but 1.4 counts it after the upgrade.
        ['isOwner on 1.3', { roles: { attendee: true }, isOwner: true }, person('boss@ext.test', { roles: { owner: true } })],
      ])("takes a guest's %s away", (_form, marks, organizer) => {
        const { boss, g } = written(marks, organizer);
        expect(JSON.stringify(g)).not.toMatch(/owner/i);
        expect(g.roles).toEqual({ attendee: true });
        expect(JSON.stringify(boss)).toMatch(/owner/i);
      });

      // Stalwart sends it to the other guests with the next change (1.0.3 to 1.4.0).
      it.each([
        ['the comment', { participationComment: 'secret' }],
        ['the delivery status', { scheduleStatus: ['5.1;Unknown'] }],
        ['when they answered', { scheduleUpdated: '2027-01-01T00:00:00Z', scheduleSequence: 2 }],
      ])('leaves out %s of a guest', (_what, left) => {
        const { g } = written({ roles: { attendee: true }, participationStatus: 'accepted', ...left });
        expect(g).toMatchObject({ roles: { attendee: true }, participationStatus: 'accepted' });
        for (const name of Object.keys(left)) expect(g).not.toHaveProperty(name);
      });
    });

    it('keeps the roles of people who are asked again', () => {
      const answered = { ...GIVEN, opt: { ...GIVEN.opt, participationStatus: 'accepted' } };
      const { participants } = readParticipantRoles(event(answered, BOSS), 'server');
      const patch: Record<string, unknown> = {
        participants: buildParticipantMap({ name: '', email: 'boss@ext.test' }, [{ name: '', email: 'opt@ext.test' }], participants, { askAgain: true }),
      };
      writeParticipantRoles(patch, true);
      const { opt } = patch.participants as Record<string, Fields>;
      expect(opt).toMatchObject({ role: 'optional', participationStatus: 'needs-action' });
      expect(opt).not.toHaveProperty('roles');
    });
  });

  it('leaves an override as the server gave it', () => {
    const entry = { 'participants/a/role': 'optional', 'participants/n': person('n@ext.test', { role: 'chair', roles: { attendee: true } }) };
    const patch: Record<string, unknown> = { recurrenceOverrides: { k: entry } };
    writeParticipantRoles(patch);
    expect(patch).toEqual({ recurrenceOverrides: { k: entry } });
  });

  it('keeps the mark of an owner who is not the organizer', () => {
    const read = readParticipantRoles(event({ a: person('a@ext.test', { isOwner: true, role: 'required', participationStatus: 'accepted' }) }, BOSS));
    const patch: Record<string, unknown> = { participants: participantsAskedAgain(read) };
    writeParticipantRoles(patch);
    expect((patch.participants as Record<string, Fields>).a).toMatchObject({ isOwner: true, role: 'required' });
  });

  // As an attendee, Stalwart's scheduling lists the organizer a second time.
  it('does not make an organizer with a role an attendee', () => {
    for (const read of [readParticipantRoles(NEW), OLD]) {
      const patch: Record<string, unknown> = { participants: read.participants };
      writeParticipantRoles(patch);
      const boss = (patch.participants as Record<string, Fields>).boss;
      expect(boss).toMatchObject({ roles: { owner: true, required: true }, isOwner: true, role: 'required' });
      expect(boss.roles).not.toHaveProperty('attendee');
    }
  });

  it('exports chair, optional and informational', () => {
    const ics = eventToICS(readParticipantRoles(NEW)).replace(/\r\n /g, '');
    expect(ics).toMatch(/^ATTENDEE;ROLE=OPT-PARTICIPANT[^\r\n]*opt@ext\.test/m);
    expect(ics).toMatch(/^ATTENDEE;ROLE=CHAIR[^\r\n]*chair@ext\.test/m);
    expect(ics).toMatch(/^ATTENDEE;ROLE=NON-PARTICIPANT[^\r\n]*info@ext\.test/m);
    expect(ics).toMatch(/^ORGANIZER:mailto:boss@ext\.test/m);
  });
});

describe('invitations', () => {
  it('tells a reply from an invitation when the file names no method', () => {
    const me = person('me@example.org', { role: 'required', roles: { attendee: true } });
    const parsed = (fields: Fields) => readParticipantRoles(event({ boss: person('boss@ext.test', { isOwner: true, roles: { attendee: true }, participationStatus: 'accepted' }), me: { ...me, ...fields } }, BOSS), 'file');
    expect(getInvitationMethod(parsed({ participationStatus: 'accepted' }))).toBe('reply');
    expect(getInvitationMethod(parsed({ participationStatus: 'needs-action' }))).toBe('request');
  });

  // Legacy Proxy reads ORGANIZER into a participant with roles.owner, and sends no organizerCalendarAddress.
  it('keeps the organizer of an invitation read by Legacy Proxy', () => {
    const boss = person('boss@ext.test', { roles: { owner: true } });
    const parsed = readParticipantRoles(event({ boss, me: person('me@example.org', { roles: { attendee: true }, participationStatus: 'needs-action' }) }), 'file');
    expect(getInvitationMethod(parsed)).toBe('request');
    expect(isOrganizer(parsed, ['boss@ext.test'])).toBe(true);
    const written: Record<string, unknown> = { participants: parsed.participants };
    writeParticipantRoles(written);
    expect((written.participants as Record<string, Fields>).boss).toMatchObject({ roles: { owner: true } });
  });
});

describe('a guest an outside invitation marks as owner (ATTENDEE;OWNER=TRUE)', () => {
  const GUEST = ['guest@example.org'];
  const FORGED = { boss: person('boss@ext.test', { isOwner: true }), guest: person(GUEST[0], { isOwner: true, participationStatus: 'needs-action' }) };
  const context = (rights: Fields) => ({
    calendarsById: new Map([['cal1', { myRights: rights as never }]]), userCalendarAddresses: GUEST, isSubscriptionCalendar: () => false,
  });

  it.each([
    ['1.4 form', FORGED],
    ['older form', { boss: person('boss@ext.test', { roles: { owner: true } }), guest: person(GUEST[0], { roles: { owner: true, attendee: true }, participationStatus: 'needs-action' }) }],
  ])('stays a guest who can answer, %s', (_form, participants) => {
    for (const read of [readParticipantRoles(event(participants, BOSS)), readParticipantRoles(event(participants, BOSS), 'file')]) {
      expect(isOrganizer(read, GUEST)).toBe(false);
      expect(getParticipantList(read).filter((p) => p.isOrganizer).map((p) => p.id)).toEqual(['boss']);
      expect(getEventEditability(read, context({ mayRSVP: true, mayWriteOwn: true }))).toBe('rsvp-only');
    }
  });

  it('is not written to the server as an owner after reading the message', () => {
    const { participants } = readParticipantRoles(event(FORGED, BOSS), 'file');
    const patch: Record<string, unknown> = { participants };
    writeParticipantRoles(patch);
    expect((patch.participants as Record<string, Fields>).guest).not.toHaveProperty('isOwner');
    expect((patch.participants as Record<string, Fields>).boss).toHaveProperty('isOwner', true);
  });

  const DATE = '2027-02-02T10:00:00';
  const marked = person(GUEST[0], { isOwner: true });
  const older = person(GUEST[0], { roles: { owner: true, attendee: true } });
  describe.each([['with', BOSS], ['without', {}]])('on one date of a series, %s an organizer address', (_label, organizer) => {
    it.each([
      ['a pointer to isOwner', { 'participants/guest/isOwner': true }],
      ['a whole map with isOwner', { participants: { boss: person('boss@ext.test'), guest: marked } }],
      ['a whole map with roles.owner', { participants: { boss: person('boss@ext.test'), guest: older } }],
      ['a whole participant', { 'participants/guest': marked }],
      ['a pointer to roles', { 'participants/guest/roles': { owner: true } }],
      ['a pointer to roles/owner', { 'participants/guest/roles/owner': true }],
      ['another organizer address', { organizerCalendarAddress: `mailto:${GUEST[0]}` }],
      ['an address to reply to', { replyTo: { imip: `mailto:${GUEST[0]}` } }],
      ['a pointer to one', { 'replyTo/imip': `mailto:${GUEST[0]}` }],
    ])('by %s, owns nothing there and is not written as an owner', (_form, entry) => {
      const series = event({ boss: person('boss@ext.test', { roles: { owner: true } }), guest: person(GUEST[0]) }, {
        ...organizer, recurrenceRules: [{ frequency: 'daily' }], recurrenceOverrides: { [DATE]: { title: 'Other', ...entry } },
      });
      const read = readParticipantRoles(series, 'file');
      const date = applyOverridePatch({ ...read, start: DATE }, read.recurrenceOverrides![DATE] as Record<string, unknown>);
      expect(date.title).toBe('Other');
      expect(isOrganizer(date, GUEST)).toBe(false);
      expect(getEventEditability(date, context({ mayRSVP: true, mayWriteOwn: true }))).not.toBe('editable');
      const written: Record<string, unknown> = { recurrenceOverrides: read.recurrenceOverrides };
      writeParticipantRoles(written);
      expect(JSON.stringify(written)).not.toMatch(/isOwner|"owner"|roles\/owner|organizerCalendarAddress|replyTo/);
    });

    it('somebody who is only in that date owns nothing', () => {
      const guest = person(GUEST[0], { roles: { owner: true }, isOwner: true });
      const series = event({ boss: person('boss@ext.test', { roles: { owner: true } }) }, { ...organizer, recurrenceOverrides: { [DATE]: { 'participants/late': guest } } });
      const read = readParticipantRoles(series, 'file');
      const date = applyOverridePatch({ ...read, start: DATE }, read.recurrenceOverrides![DATE] as Record<string, unknown>);
      expect(date.participants?.late).toMatchObject({ calendarAddress: `mailto:${GUEST[0]}` });
      expect(isOrganizer(date, GUEST)).toBe(false);
      expect(JSON.stringify(read.recurrenceOverrides)).not.toMatch(/owner/i);
    });

    // Without an organizer address such a date has no owner at all, like a plain event.
    it('put in the place of the organizer, is not the organizer', () => {
      const boss = person('boss@ext.test', { roles: { owner: true } });
      const read = readParticipantRoles(event({ boss, guest: person(GUEST[0]) }, { ...organizer, recurrenceOverrides: { [DATE]: { 'participants/boss': older } } }), 'file');
      const date = applyOverridePatch({ ...read, start: DATE }, read.recurrenceOverrides![DATE] as Record<string, unknown>);
      expect(isOrganizer(date, GUEST)).toBe(false);
      expect(JSON.stringify(read.recurrenceOverrides)).not.toMatch(/owner/i);
    });

    it('leaves the organizer theirs', () => {
      const boss = person('boss@ext.test', { roles: { owner: true } });
      const overrides = { [DATE]: { participants: { boss, guest: older } }, '2027-02-03T10:00:00': { 'participants/boss/isOwner': true } };
      const read = readParticipantRoles(event({ boss, guest: person(GUEST[0]) }, { ...organizer, recurrenceOverrides: overrides }), 'file');
      expect(read.recurrenceOverrides).toMatchObject({ [DATE]: { participants: { boss: { roles: { owner: true } } } }, '2027-02-03T10:00:00': { 'participants/boss/isOwner': true } });
      const date = applyOverridePatch({ ...read, start: DATE }, read.recurrenceOverrides![DATE] as Record<string, unknown>);
      expect(isOrganizer(date, ['boss@ext.test'])).toBe(true);
    });
  });

  // Legacy Proxy sends no organizer address, and a changed date with everybody in it.
  it('leaves an organizer read by Legacy Proxy theirs on a date that repeats everybody', () => {
    const people = { boss: person('boss@ext.test', { roles: { owner: true }, participationStatus: 'accepted' }), guest: person(GUEST[0], { roles: { attendee: true } }) };
    const read = readParticipantRoles(event(people, { recurrenceOverrides: { [DATE]: { start: '2027-02-02T14:00:00', participants: people } } }), 'file');
    expect(read.recurrenceOverrides?.[DATE]).toEqual({ start: '2027-02-02T14:00:00', participants: people });
    const date = applyOverridePatch({ ...read, start: DATE }, read.recurrenceOverrides![DATE] as Record<string, unknown>);
    expect(isOrganizer(date, ['boss@ext.test'])).toBe(true);
    expect(isOrganizer(date, GUEST)).toBe(false);
  });

  it('owns nothing in a file that names no organizer', () => {
    const read = readParticipantRoles(event({ guest: FORGED.guest }), 'file');
    expect(isOrganizer(read, GUEST)).toBe(false);
    expect(read.participants?.guest).not.toHaveProperty('isOwner');
  });

  it('is taken off when the server parses the file', async () => {
    request.mockResolvedValue({ methodResponses: [['CalendarEvent/parse', { parsed: { b1: [event(FORGED, BOSS)] } }, '0']] } as never);
    const [read] = await parseCalendarBlob('b1');
    expect(isOrganizer(read, GUEST)).toBe(false);
    expect(isOrganizer(read, ['boss@ext.test'])).toBe(true);
  });
});

it('offers an organizer no change the server refuses while somebody else is the owner', () => {
  const read = readParticipantRoles(event({ boss: person('boss@ext.test'), a: person('a@ext.test', { isOwner: true }) }, BOSS));
  const context = (rights: Fields) => ({
    calendarsById: new Map([['cal1', { myRights: rights as never }]]), userCalendarAddresses: ['boss@ext.test'], isSubscriptionCalendar: () => false,
  });
  expect(getEventEditability(read, context({ mayWriteOwn: true }))).toBe('read-only');
  expect(getEventEditability(read, context({ mayWriteAll: true }))).toBe('editable');
});
