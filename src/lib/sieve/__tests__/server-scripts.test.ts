import { describe, it, expect } from 'vitest';
import { splitServerScripts, isServerScript } from '../server-scripts';

const s = (name: string) => ({ name });

describe('splitServerScripts', () => {
  it('picks managed over a legacy vacation script and keeps both out of the filters', () => {
    const vacation = s('vacation');
    const managed = s('managed');
    const filters = s('filters');
    const split = splitServerScripts([vacation, managed, filters]);
    expect(split.vacationScript).toBe(managed);
    expect(split.vacationScriptName).toBe('managed');
    expect(split.filters).toEqual([filters]);
  });

  it('falls back to vacation where there is no managed script', () => {
    const vacation = s('vacation');
    const split = splitServerScripts([s('filters'), vacation]);
    expect(split.vacationScript).toBe(vacation);
    expect(split.vacationScriptName).toBe('vacation');
    expect(split.filters).toEqual([s('filters')]);
    const none = splitServerScripts([s('filters')]);
    expect(none.vacationScript).toBeUndefined();
    expect(none.vacationScriptName).toBe('vacation');
  });

  it('matches names case-insensitively', () => {
    const managed = s('Managed');
    const split = splitServerScripts([managed, s('filters')]);
    expect(split.vacationScript).toBe(managed);
    expect(split.vacationScriptName).toBe('managed');
    expect(isServerScript('VACATION')).toBe(true);
    expect(isServerScript('filters')).toBe(false);
  });
});
