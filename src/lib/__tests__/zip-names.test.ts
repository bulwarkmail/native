import { describe, expect, it } from 'vitest';
import { createUniqueZipPath } from '../zip-names';

describe('createUniqueZipPath', () => {
  it('numbers names that differ only in case, one file on Windows and macOS', () => {
    expect(['Report.pdf', 'report.pdf', 'report (1).pdf', 'a/Report.pdf', 'notes', 'Notes', '.env', '.ENV'].map(createUniqueZipPath()))
      .toEqual(['Report.pdf', 'report (1).pdf', 'report (1) (1).pdf', 'a/Report.pdf', 'notes', 'Notes (1)', '.env', '.ENV (1)']);
  });
});
