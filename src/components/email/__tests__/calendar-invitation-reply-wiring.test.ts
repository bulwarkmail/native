import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const banner = fs.readFileSync(
  path.resolve(__dirname, '../CalendarInvitationBanner.tsx'),
  'utf8',
);

describe('CalendarInvitationBanner presentation (#1688, #1811)', () => {
  it('remounts inner banner state when the invitation key changes', () => {
    expect(banner).toMatch(/<MessageInvitationBanner\s+key=\{invitationKey\}/);
  });

  it('hides trust warnings, pickers, and action buttons for meeting replies', () => {
    expect(banner).toContain('const isReply = isResponseOnly(method);');
    expect(banner).toContain('const canRsvp = asksForAnswer(method) && !!me;');
    expect(banner).toContain('{trust && !isReply && (');
    expect(banner).toContain("{state !== 'done' && !isReply && (");
    expect(banner).toContain("{!targetCalendar && state !== 'done' && !isReply && (");
  });
});
