import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { numberFromField } from '../../../lib/recurrence';

// Checked on the source: the suite has no React Native renderer.
const editor = fs.readFileSync(path.resolve(__dirname, '../RecurrenceEditor.tsx'), 'utf8');

describe('a number typed in the custom repeat editor', () => {
  it('counts while the keyboard is still up', () => {
    const input = editor.slice(editor.indexOf('function NumberInput'), editor.indexOf('export function RecurrenceEditor'));
    expect(input).toMatch(/onChangeText=\{\(typed\) => \{\s*setText\(typed\);\s*onChange\(numberFromField\(typed, min, max\)\);\s*\}\}/);
  });

  it('stays within the range of its field', () => {
    expect(numberFromField('2', 1, 999)).toBe(2);
    expect(numberFromField('40', 1, 31)).toBe(31);
    expect(numberFromField('0', 1, 31)).toBe(1);
    expect(numberFromField('', 1, 31)).toBe(1);
  });
});
