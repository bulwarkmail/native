import { describe, expect, it } from 'vitest';
import { bottomQuickActionsFor, swipeActionShown, withoutArchive } from '../swipe-actions';

describe('archive action gate', () => {
  it('shows a stored Archive swipe as none while archiving is off', () => {
    expect(swipeActionShown('archive', false)).toBe('none');
    expect(swipeActionShown('archive', true)).toBe('archive');
    expect(swipeActionShown('delete', false)).toBe('delete');
  });

  it('drops Archive from the pickers while archiving is off', () => {
    const options = [{ value: 'none' }, { value: 'archive' }, { value: 'delete' }];
    expect(withoutArchive(options, false).map((o) => o.value)).toEqual(['none', 'delete']);
    expect(withoutArchive(options, true).map((o) => o.value)).toEqual(['none', 'archive', 'delete']);
  });

  it('empties a stored Archive slot of the reader bar while archiving is off', () => {
    expect(bottomQuickActionsFor(['prev', 'archive', 'delete', 'reply', 'next'], false)).toEqual(['prev', 'none', 'delete', 'reply', 'next']);
    expect(bottomQuickActionsFor(['archive', 'delete', 'reply'], false)).toEqual(['prev', 'none', 'delete', 'reply', 'next']);
    expect(bottomQuickActionsFor(['archive', 'delete', 'reply'], true)).toEqual(['prev', 'archive', 'delete', 'reply', 'next']);
  });
});
