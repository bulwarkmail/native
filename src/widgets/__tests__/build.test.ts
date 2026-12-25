import { describe, expect, it } from 'vitest';
import type { CalendarEvent } from '../../api/types';
import { toEventItem, toTaskItem, widgetTasks } from '../build';
import { blockingEvents } from '../derive';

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

describe('widgetTasks', () => {
  it('keeps the overdue and open tasks and counts the ones left out', () => {
    const now = new Date(2026, 8, 28, 9).getTime();
    const done = Array.from({ length: 45 }, (_, i) => toTaskItem(task({ id: `d${i}`, progress: 'completed' }), undefined, 'acc'));
    const overdue = toTaskItem(task({ id: 'late', due: '2026-09-20' }), undefined, 'acc');
    const { items, more } = widgetTasks([...done, overdue], now);
    expect(items).toHaveLength(40);
    expect(items[0].id).toBe('late');
    expect(more).toEqual({ open: 0, done: 6 });
    expect(widgetTasks([overdue], now)).toEqual({ items: [overdue] });
  });
});

describe('toEventItem', () => {
  it('says which events are shown as free, and those are not busy time', () => {
    const item = (id: string, freeBusyStatus?: string) => toEventItem(
      { ...task({}), id, start: '2026-09-28T10:00:00', duration: 'PT1H', freeBusyStatus } as CalendarEvent, new Map(), [], 'login',
    );
    expect(blockingEvents([item('a', 'free'), item('b', 'busy'), item('c')]).map((e) => e.id)).toEqual(['b', 'c']);
  });
});
