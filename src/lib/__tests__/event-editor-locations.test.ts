import { describe, expect, it } from 'vitest';
import { locationFieldsToSave } from '../event-editor-locations';
import type { CalendarEvent } from '../../api/types';

const event = {
  id: 'e1',
  title: 'Planning',
  locations: {
    hq: { '@type': 'Location', name: 'Head office', description: 'Entrance B', coordinates: 'geo:52.5,13.4' },
    lab: { '@type': 'Location', name: 'Lab' },
  },
  virtualLocations: {
    jitsi: { '@type': 'VirtualLocation', name: 'Team room', uri: 'https://meet.example.com/a', features: { video: true } },
    phone: { '@type': 'VirtualLocation', name: 'Dial-in', uri: 'tel:+49301234' },
  },
} as unknown as CalendarEvent;

describe('locationFieldsToSave', () => {
  it('leaves places and links out when their text was not changed', () => {
    expect(locationFieldsToSave(event, 'Head office', 'https://meet.example.com/a')).toEqual({});
    const unnamed = { id: 'e2', locations: { a: { coordinates: 'geo:52.5,13.4' } } } as unknown as CalendarEvent;
    expect(locationFieldsToSave(unnamed, '', '')).toEqual({});
  });

  it('changes only the text of the first place and link', () => {
    expect(locationFieldsToSave(event, ' Annex ', 'https://meet.example.com/b')).toEqual({
      locations: { hq: { ...event.locations!.hq, name: 'Annex' }, lab: event.locations!.lab },
      virtualLocations: {
        jitsi: { ...event.virtualLocations!.jitsi, uri: 'https://meet.example.com/b' },
        phone: event.virtualLocations!.phone,
      },
    });
  });

  it('removes the first place when its text is cleared, and the field with the last one', () => {
    expect(locationFieldsToSave(event, '', 'https://meet.example.com/a')).toEqual({ locations: { lab: event.locations!.lab } });
    const one = { id: 'e3', locations: { a: { name: 'Lab' } } } as unknown as CalendarEvent;
    expect(locationFieldsToSave(one, '', '')).toEqual({ locations: null });
  });

  it('adds a place and a link to an event without them', () => {
    expect(locationFieldsToSave(null, 'Lab', 'https://meet.example.com/a')).toEqual({
      locations: { 'loc-1': { '@type': 'Location', name: 'Lab' } },
      virtualLocations: { 'vloc-1': { '@type': 'VirtualLocation', name: 'Video call', uri: 'https://meet.example.com/a' } },
    });
  });
});
