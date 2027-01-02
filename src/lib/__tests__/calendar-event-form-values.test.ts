import { describe, expect, it } from 'vitest';
import type { CalendarEvent } from '../../api/types';
import { savedStatusFields } from '../calendar-event-form-values';

const DEFAULTS = { status: 'confirmed', freeBusyStatus: 'busy', privacy: 'public' } as const;
const event = (fields: Partial<CalendarEvent> = {}) => ({ id: 'e1', start: '2027-02-01T10:00:00', ...fields }) as CalendarEvent;

// `confirmed` or `public` where there was none mails every guest (measured on Stalwart 1.0.3, 1.3.2 and 1.4.0).
describe('savedStatusFields', () => {
  it('writes nothing for an event left alone, with the fields or without', () => {
    expect(savedStatusFields(event(), DEFAULTS)).toEqual({});
    const set = { status: 'tentative', freeBusyStatus: 'free', privacy: 'private' } as const;
    expect(savedStatusFields(event(set), set)).toEqual({});
  });

  it('writes what the user changed, back to the defaults too', () => {
    expect(savedStatusFields(event(), { ...DEFAULTS, freeBusyStatus: 'free' })).toEqual({ freeBusyStatus: 'free' });
    expect(savedStatusFields(event({ status: 'tentative', privacy: 'secret' }), DEFAULTS)).toEqual({ status: 'confirmed', privacy: 'public' });
  });

  it('writes all of them for a new event', () => {
    expect(savedStatusFields(null, DEFAULTS)).toEqual(DEFAULTS);
  });
});
