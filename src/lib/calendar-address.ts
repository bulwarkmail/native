import type { CalendarEvent, Participant } from '../api/types';

// Port of the webmail's lib/calendar-address.ts.

// Stalwart uses calendarAddress instead of email/sendTo. Exchange also
// writes the scheme in upper case.
export function calendarEmail(address: string): string {
  return address.replace(/^mailto:/i, '');
}

/**
 * Check if a participant matches any of the given email addresses.
 * Checks p.email, p.calendarAddress (mailto:...), and p.sendTo values.
 */
export function participantMatchesEmail(p: Participant, lowerEmails: string[]): boolean {
  if (p.email && lowerEmails.includes(p.email.toLowerCase())) return true;
  if (p.calendarAddress) {
    const addr = calendarEmail(p.calendarAddress).toLowerCase();
    if (addr && lowerEmails.includes(addr)) return true;
  }
  if (p.sendTo) {
    for (const addr of Object.values(p.sendTo)) {
      const normalized = calendarEmail(addr).toLowerCase();
      if (normalized && lowerEmails.includes(normalized)) return true;
    }
  }
  return false;
}

export function normalizeEmailAddress(value?: string | null): string | null {
  if (!value) return null;
  const normalized = calendarEmail(value.trim()).toLowerCase();
  return normalized || null;
}

export function normalizedParticipantEmail(participant: Participant): string | null {
  const direct = normalizeEmailAddress(participant.email) ?? normalizeEmailAddress(participant.calendarAddress);
  if (direct) return direct;
  for (const address of Object.values(participant.sendTo ?? {})) {
    const normalized = normalizeEmailAddress(address);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * Who organizes the event: its ORGANIZER address, and that person among the
 * participants. An event without the address goes by the roles, the owner
 * before a chair: whoever leads a meeting needn't be its organizer.
 */
export function eventOrganizer(event: Partial<CalendarEvent>): { email: string | null; participant: Participant | null } {
  const participants = Object.values(event.participants ?? {});
  const address = normalizeEmailAddress(event.organizerCalendarAddress);
  if (address) return { email: address, participant: participants.find((p) => participantMatchesEmail(p, [address])) ?? null };
  const participant = participants.find((p) => p.roles?.owner) ?? participants.find((p) => p.roles?.chair) ?? null;
  return { email: participant && normalizedParticipantEmail(participant), participant };
}
