import { describe, expect, it } from 'vitest';
import { isWritableCollection, resolveDefaultCollection } from '../collection-defaults';
import type { Calendar } from '../../api/types';

describe('collection-defaults', () => {
  const ownDefault = { id: 'c1', name: 'Personal', isShared: false, isDefault: true, myRights: { mayWriteAll: true } } as unknown as Calendar;
  const sharedWritable = { id: 'acct:s1', originalId: 's1', name: 'Team', isShared: true, isDefault: false, myRights: { mayWriteAll: true } } as unknown as Calendar;
  const sharedReadOnly = { id: 'acct:s2', originalId: 's2', name: 'RO', isShared: true, isDefault: false, myRights: { mayReadItems: true } } as unknown as Calendar;

  it('determines writability from rights independently of ownership', () => {
    expect(isWritableCollection(ownDefault)).toBe(true);
    expect(isWritableCollection(sharedWritable)).toBe(true);
    expect(isWritableCollection(sharedReadOnly)).toBe(false);
  });

  it('prefers the chosen writable shared default and ignores read-only choices', () => {
    expect(resolveDefaultCollection('calendar', [ownDefault, sharedWritable], 'login-1', { 'calendar:login-1': 's1' })?.id).toBe('acct:s1');
    expect(resolveDefaultCollection('calendar', [ownDefault, sharedReadOnly], 'login-1', { 'calendar:login-1': 's2' })?.id).toBe('c1');
    expect(resolveDefaultCollection('calendar', [ownDefault, sharedWritable], 'login-1', {})?.id).toBe('c1');
  });
});
