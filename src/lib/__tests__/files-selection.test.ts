import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { pruneFileSelection } from '../files-selection';

describe('pruneFileSelection', () => {
  it('drops hidden, removed and shared rows while keeping visible selections', () => {
    const selection = new Set(['a', 'b', 'shared-1', 'filtered-out']);
    const visible = [
      { id: 'a', isShared: false },
      { id: 'shared-1', isShared: true },
      { id: 'c', isShared: false },
    ];
    expect([...pruneFileSelection(selection, visible)]).toEqual(['a']);
  });

  it('returns an empty set when nothing selected remains visible', () => {
    const selection = new Set(['gone']);
    expect(pruneFileSelection(selection, [{ id: 'other', isShared: false }]).size).toBe(0);
  });

  it('is wired into FilesScreen before paint and closes the menu when selection empties', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../screens/FilesScreen.tsx'), 'utf8');
    expect(src).toMatch(/useLayoutEffect\(\(\) => \{\s*if \(!selection\.size\) return;\s*const kept = pruneFileSelection\(selection, visibleFiles\);\s*if \(kept\.size !== selection\.size\) setSelection\(kept\);\s*if \(!kept\.size\) setSelectionMenuOpen\(false\);\s*\}, \[visibleFiles, selection\]\)/);
  });
});
