import { describe, it, expect } from 'vitest';
import {
  findMeetingLink,
  isMeetingLabel,
  locationAction,
  mapsUrl,
  meetingProviderOf,
  primaryLocationName,
  unwrapSafeLink,
} from '../event-links';
import { isSafeExternalUrl } from '../open-url';

/**
 * A Teams invitation fills LOCATION with "Microsoft Teams Meeting" and leaves
 * the join URL in the description, next to help and dial-in links. The sheet
 * must still offer a single "Join" button, and a real address must open the
 * maps app.
 */

const TEAMS_JOIN = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_NjQ5%40thread.v2/0?context=%7b%22Tid%22%3a%22abc%22%7d';

const TEAMS_DESCRIPTION = [
  '________________________________________________________________________________',
  'Réunion Microsoft Teams',
  'Rejoindre sur votre ordinateur, application mobile ou appareil de salle',
  `Cliquez ici pour participer à la réunion<${TEAMS_JOIN}>`,
  'ID de la réunion : 319 560 123 45',
  'Code secret : CTYa9',
  'Télécharger Teams<https://www.microsoft.com/fr-fr/microsoft-teams/download-app> | Rejoindre sur le web<https://www.microsoft.com/microsoft-teams/join-a-meeting>',
  'En savoir plus<https://aka.ms/JoinTeamsMeeting> | Options de réunion<https://teams.microsoft.com/meetingOptions/?organizerId=1>',
].join('\n');

describe('findMeetingLink', () => {
  it('prefers the structured virtual location', () => {
    expect(findMeetingLink({
      virtualLocations: { v: { uri: 'https://zoom.us/j/123' } },
      description: TEAMS_DESCRIPTION,
    })).toEqual({ uri: 'https://zoom.us/j/123', provider: 'Zoom', derived: false });
  });

  it('digs the Teams join URL out of the description, skipping help links', () => {
    expect(findMeetingLink({
      locations: { l: { name: 'Réunion Microsoft Teams' } },
      description: TEAMS_DESCRIPTION,
    })).toEqual({ uri: TEAMS_JOIN, provider: 'Teams', derived: true });
  });

  it('recognises the short Teams, Meet and Zoom forms', () => {
    expect(findMeetingLink({ description: 'Join: https://teams.microsoft.com/meet/31956012345?p=CTYa9' })?.provider).toBe('Teams');
    expect(findMeetingLink({ description: 'Meet: https://meet.google.com/abc-defg-hij.' })?.uri).toBe('https://meet.google.com/abc-defg-hij');
    expect(findMeetingLink({ description: 'https://us02web.zoom.us/j/8812345?pwd=xyz' })?.provider).toBe('Zoom');
  });

  it('takes a meeting URL used as the location', () => {
    expect(findMeetingLink({ locations: { l: { name: 'https://meet.jit.si/standup' } } })?.uri).toBe('https://meet.jit.si/standup');
  });

  it('unwraps Outlook Safe Links', () => {
    const wrapped = `https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent(TEAMS_JOIN)}&data=05`;
    expect(findMeetingLink({ description: `Join<${wrapped}>` })?.uri).toBe(TEAMS_JOIN);
  });

  it('ignores ordinary links', () => {
    expect(findMeetingLink({ description: 'Agenda: https://docs.example.com/agenda https://aka.ms/JoinTeamsMeeting' })).toBeNull();
    expect(findMeetingLink({})).toBeNull();
  });

  it('falls back to an openable non-web virtual location, never a script one', () => {
    expect(findMeetingLink({ virtualLocations: { v: { uri: 'tel:+33123456789' } } }))
      .toEqual({ uri: 'tel:+33123456789', derived: false });
    expect(findMeetingLink({ virtualLocations: { v: { uri: 'javascript:alert(1)' } } })).toBeNull();
    expect(findMeetingLink({ virtualLocations: { v: { uri: 'data:text/html,x' } } })).toBeNull();
  });

  // openExternalUrl refuses these schemes, so offering one gave a Join button
  // and a location tap that did nothing.
  it('never offers an app-scheme link the app cannot open', () => {
    for (const uri of ['msteams:/l/meetup-join/19%3a1', 'zoommtg://zoom.us/join?confno=1', 'sip:room@example.com']) {
      expect(findMeetingLink({ virtualLocations: { v: { uri } } })).toBeNull();
      expect(isSafeExternalUrl(uri)).toBe(false);
    }
    expect(findMeetingLink({
      virtualLocations: { a: { uri: 'msteams:/l/meetup-join/19%3a1' }, b: { uri: 'tel:+33123456789' } },
    })?.uri).toBe('tel:+33123456789');
  });

  it('recognises the Zoom web-client join path', () => {
    expect(findMeetingLink({ description: 'https://acme.zoom.us/wc/join/8812345?pwd=x' })?.provider).toBe('Zoom');
  });

  it('skips a virtual location that is not a web URL', () => {
    expect(findMeetingLink({
      virtualLocations: { v: { uri: 'tel:+33123456789' } },
      description: 'https://meet.google.com/abc-defg-hij',
    })?.provider).toBe('Google Meet');
  });
});

describe('meetingProviderOf / unwrapSafeLink', () => {
  it('rejects look-alike hosts', () => {
    expect(meetingProviderOf('https://teams.microsoft.com.evil.example/l/meetup-join/x')).toBeNull();
    expect(meetingProviderOf('https://notzoom.us/j/1')).toBeNull();
  });

  it('leaves non-wrapped URLs alone', () => {
    expect(unwrapSafeLink('https://example.com/?url=https://x.y')).toBe('https://example.com/?url=https://x.y');
  });
});

describe('locationAction', () => {
  const meeting = { uri: TEAMS_JOIN, provider: 'Teams', derived: true };

  it('searches the maps for a postal address', () => {
    expect(locationAction('12 rue de la Paix, 75002 Paris', meeting)).toEqual({ kind: 'maps', query: '12 rue de la Paix, 75002 Paris' });
  });

  it('joins the meeting when the location only names the service', () => {
    expect(locationAction('Réunion Microsoft Teams', meeting)).toEqual({ kind: 'url', uri: TEAMS_JOIN });
    expect(locationAction('Microsoft Teams Meeting', null)).toEqual({ kind: 'maps', query: 'Microsoft Teams Meeting' });
  });

  it('opens a URL location', () => {
    expect(locationAction(' https://example.com/room ', null)).toEqual({ kind: 'url', uri: 'https://example.com/room' });
  });

  it('only treats a bare service name as a meeting', () => {
    for (const label of ['Zoom', 'Réunion Microsoft Teams', 'Microsoft Teams Meeting', 'Google Meet', 'En ligne', 'Visioconférence']) {
      expect(isMeetingLabel(label)).toBe(true);
    }
    for (const label of ['Salle Teams 3', 'Salle Teams', 'Studio Zoom', 'Salle Visio', 'Café en ligne droite, Paris']) {
      expect(isMeetingLabel(label)).toBe(false);
    }
  });
});

describe('mapsUrl', () => {
  it('uses the geo: intent on Android by default', () => {
    expect(mapsUrl('12 rue de la Paix,\n75002 Paris', 'android')).toBe('geo:0,0?q=12%20rue%20de%20la%20Paix%2C%2075002%20Paris');
  });

  it('uses the Google Maps universal link elsewhere by default', () => {
    expect(mapsUrl('Gare de Lyon', 'ios')).toBe('https://www.google.com/maps/search/?api=1&query=Gare%20de%20Lyon');
  });

  it('honors the chosen map service provider', () => {
    expect(mapsUrl('Gare de Lyon', 'android', 'openstreetmap')).toBe('https://www.openstreetmap.org/search?query=Gare%20de%20Lyon');
    expect(mapsUrl('Gare de Lyon', 'android', 'cartes')).toBe('https://cartes.app/?q=Gare%20de%20Lyon');
    expect(mapsUrl('Gare de Lyon', 'android', 'google')).toBe('https://www.google.com/maps/search/?api=1&query=Gare%20de%20Lyon');
  });
});

describe('primaryLocationName', () => {
  it('trims and drops blank names', () => {
    expect(primaryLocationName({ locations: { a: { name: '  ' } } })).toBeUndefined();
    expect(primaryLocationName({ locations: { a: { name: ' Lyon ' } } })).toBe('Lyon');
  });
});
