import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Checked on the source: the suite has no React Native renderer.
const src = fs.readFileSync(path.resolve(__dirname, '..', 'CalendarScreen.tsx'), 'utf8');

describe('the editor of a repeating event opens again with the edits', () => {
  it('keeps the stored event next to them, for the next save to compare with', () => {
    const cancel = src.slice(src.indexOf('const cancelScope = '), src.indexOf('const handleDeleteFromModal = '));
    expect(cancel).toMatch(/setModalEvent\(pending\.event\);\s+setModalEdits\(pending\);/);
    expect(src).toMatch(/event=\{modalEvent\}\s+edits=\{modalEdits\}/);
  });
});
