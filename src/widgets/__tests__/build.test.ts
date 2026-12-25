import { describe, expect, it } from 'vitest';
import type { CalendarEvent } from '../../api/types';
import { toTaskItem } from '../build';

const task = (extra: Partial<CalendarEvent>) =>
  ({ id: 't1', uid: 'u1', title: 'Report', start: '', calendarIds: {}, ...extra }) as CalendarEvent;

describe('toTaskItem', () => {
  it('reads a due time in the task\'s own zone, and a due date as that day', () => {
    const timed = toTaskItem(task({ due: '2026-09-28T17:00:00', timeZone: 'America/New_York' }), undefined, 'acc');
    expect(timed).toMatchObject({ due: Date.parse('2026-09-28T21:00:00Z'), dueHasTime: true });
    const day = toTaskItem(task({ due: '2026-09-28' }), undefined, 'acc');
    expect(day).toMatchObject({ due: new Date(2026, 8, 28).getTime(), dueHasTime: false });
  });
});
