import { describe, expect, it } from 'vitest';
import { Attendees, Events } from '../../android-columns';
import { addressGroups } from '../../calendar/attendees';
import { applyAttendeeEdits } from '../../calendar/edits';
import { calendarPlanner } from '../../calendar/planner';
import type { CalendarEventWire } from '../../wire';
import { Harness, ME, serverApply, single, utc } from './harness';

/*
 * Stalwart 1.4 gives a participant one `role` and `isOwner`, where 1.3 and
 * older give `roles`; each stores the form it doesn't know (measured on
 * 1.0.3, 1.3.2 and 1.4.0 on 2026-12-28).
 */

type Fields = Record<string, unknown>;
const person = (address: string, fields: Fields = {}) => ({ '@type': 'Participant', calendarAddress: `mailto:${address}`, ...fields });
const meeting = (participants: Record<string, Fields>, fields: Fields = {}) =>
  single({ participants, organizerCalendarAddress: 'mailto:boss@example.net', ...fields } as Partial<CalendarEventWire>);

async function synced(event: CalendarEventWire) {
  const h = await new Harness().setup();
  await h.download(event);
  return { h, id: Number(h.masterRow(event.id)._id) };
}

/** [address, relationship (2: organizer), type (1: required, 2: optional)] of an event row's attendees. */
const attendees = (h: Harness, id: number) => h.fake.rows('attendees', `${Attendees.EVENT_ID} = ?`, [id])
  .map((a) => [a[Attendees.ATTENDEE_EMAIL], a[Attendees.ATTENDEE_RELATIONSHIP], a[Attendees.ATTENDEE_TYPE]]);

function setType(h: Harness, id: number, address: string, type: number) {
  h.fake.table('attendees').forEach((a) => {
    if (a.event_id === id && a[Attendees.ATTENDEE_EMAIL] === address) a[Attendees.ATTENDEE_TYPE] = type;
  });
  h.fake.user.updateEvent(id, {});
}

async function patchOf(h: Harness): Promise<Fields> {
  const plan = calendarPlanner.planUpload((await h.local('e1'))!, h.ctx);
  if (plan.kind !== 'upload' || plan.actions[0].kind !== 'update') throw new Error(`no update: ${plan.kind}`);
  return plan.actions[0].patch;
}

describe('reading either form', () => {
  it.each([
    ['1.4', { boss: person('boss@example.net', { isOwner: true }), opt: person('opt@example.net', { role: 'optional' }), forged: person('forged@example.net', { isOwner: true, role: 'required' }) }],
    ['1.3', { boss: person('boss@example.net', { roles: { owner: true } }), opt: person('opt@example.net', { roles: { optional: true } }), forged: person('forged@example.net', { roles: { required: true } }) }],
    // Another program changed the roles since the app wrote both forms: what 1.3 only stores is old.
    ['1.3, with fields it only stores', {
      boss: person('boss@example.net', { roles: { owner: true }, isOwner: true }), opt: person('opt@example.net', { roles: { optional: true, attendee: true }, role: 'required' }),
      forged: person('forged@example.net', { roles: { attendee: true }, role: 'optional' }),
    }],
  ])('shows who organizes and who is optional, %s', async (_version, participants) => {
    const { h, id } = await synced(meeting(participants));
    expect(attendees(h, id)).toEqual([['boss@example.net', 2, 1], ['opt@example.net', 1, 2], ['forged@example.net', 1, 1]]);
  });

  it('shows a guest as required again on the date that says so', async () => {
    const opt = person('opt@example.net', { role: 'optional', roles: { attendee: true, optional: true } });
    const { h } = await synced(meeting({ boss: person('boss@example.net', { isOwner: true }), opt }, {
      recurrenceRule: { frequency: 'daily', count: 3 }, recurrenceOverrides: { '2026-10-07T12:00:00': { 'participants/opt/role': null } },
    }));
    const [date] = (await h.local('e1'))!.exceptions;
    expect(attendees(h, date.eventId)).toEqual([['boss@example.net', 2, 1], ['opt@example.net', 1, 1]]);
  });
});

describe('writing both forms', () => {
  const mine = { me: person(ME, { isOwner: true, participationStatus: 'accepted' }), bob: person('bob@example.net', { roles: { attendee: true } }), opt: person('opt@example.net', { role: 'optional' }) };
  const own = () => meeting(mine, { organizerCalendarAddress: `mailto:${ME}` });

  it('when a guest becomes optional or required again, and leaves the others alone', async () => {
    const { h, id } = await synced(own());
    setType(h, id, 'bob@example.net', 2);
    setType(h, id, 'opt@example.net', 1);
    const patch = await patchOf(h);
    expect(patch).toEqual({
      'participants/bob/roles': { attendee: true, optional: true }, 'participants/bob/role': 'optional',
      'participants/opt/roles': { required: true }, 'participants/opt/role': 'required',
    });
    const after = serverApply(own(), patch);
    await h.download(after);
    expect(attendees(h, id)).toEqual([[ME, 2, 1], ['bob@example.net', 1, 2], ['opt@example.net', 1, 1]]);
  });

  const older = { ...mine, me: person(ME, { roles: { owner: true }, isOwner: true, participationStatus: 'accepted' }) };
  it.each([
    ['1.4', mine, { isOwner: true, role: 'required' }],
    ['1.4, next to roles', mine, { isOwner: true, roles: { attendee: true } }],
    ['1.3', older, { roles: { owner: true, attendee: true } }],
    ['1.3, only stored', older, { roles: { attendee: true }, isOwner: true }],
  ])('leaves the organizer the only one when the type of a guest changes, on %s', async (_label, people, guest) => {
    const { h, id } = await synced(meeting({ ...people, g: person('g@example.net', guest) }, { organizerCalendarAddress: `mailto:${ME}` }));
    setType(h, id, 'g@example.net', 2);
    const patch = await patchOf(h);
    expect(patch).toMatchObject({ 'participants/g/roles': expect.objectContaining({ optional: true }), 'participants/g/role': 'optional' });
    expect(Object.keys(patch).every((path) => path.startsWith('participants/g/'))).toBe(true);
    expect(JSON.stringify(patch)).not.toContain('"owner"');
    expect(patch['participants/g/isOwner'] ?? null).toBeNull();
    expect('participants/g/isOwner' in patch).toBe('isOwner' in guest);
  });

  it.each([['1.4', { isOwner: true, role: 'required' }], ['1.3', { roles: { owner: true, attendee: true } }]])('keeps the organizer when their own type changes, on %s', (_label, boss) => {
    const row = (type: number) => ({ [Attendees.ATTENDEE_EMAIL]: 'boss@example.net', [Attendees.ATTENDEE_NAME]: null, [Attendees.ATTENDEE_TYPE]: type, [Attendees.ATTENDEE_STATUS]: 1, [Attendees.ATTENDEE_RELATIONSHIP]: 2 });
    const event = meeting({ boss: person('boss@example.net', boss), g: person('g@example.net') });
    const self = { ownerAccount: ME, selfAddresses: [ME] };
    const [group] = addressGroups(event.participants, self).filter((g) => g.ids.includes('boss'));
    const { participants } = applyAttendeeEdits(event, [{ kind: 'change', key: group.key, row: row(2), baseline: row(1) }], self, () => 'k', false);
    expect(participants.boss).toMatchObject({ isOwner: true, role: 'optional', roles: { owner: true, optional: true } });
  });

  it('for a new guest', async () => {
    const { h, id } = await synced(own());
    h.fake.user.addAttendee(id, { [Attendees.ATTENDEE_EMAIL]: 'new@example.net', [Attendees.ATTENDEE_TYPE]: 2, [Attendees.ATTENDEE_STATUS]: 3 });
    expect(Object.values(await patchOf(h))).toEqual([expect.objectContaining({ roles: { attendee: true, optional: true }, role: 'optional' })]);
  });

  it('sends everybody else back as the server gave them with an answer to one date', async () => {
    const participants = { boss: person('boss@example.net', { isOwner: true }), opt: person('opt@example.net', { role: 'optional' }), me: person(ME, { role: 'required', participationStatus: 'needs-action' }) };
    const { h, id } = await synced(meeting(participants, { recurrenceRule: { frequency: 'daily', count: 3 } }));
    h.fake.user.exceptionViaUri(id, utc('2026-10-07T10:00:00Z'), { [Events.SELF_ATTENDEE_STATUS]: 1, [Events.STATUS]: 1 });
    const [override] = Object.values((await patchOf(h)).recurrenceOverrides as Record<string, Fields>);
    expect(override.participants).toEqual({ ...participants, me: { ...participants.me, participationStatus: 'accepted' } });
  });
});
