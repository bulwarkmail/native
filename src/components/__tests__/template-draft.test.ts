import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { templateDraftChanged } from '../settings/template-draft';

const opened = { name: 'Offer', subject: 'Our offer', body: 'Hello', category: '', isFavorite: false };

describe('template editor', () => {
  it('asks before closing only when something changed', () => {
    expect(templateDraftChanged(opened, { ...opened, isHTML: false })).toBe(false);
    expect(templateDraftChanged(opened, { ...opened, body: 'Hello,' })).toBe(true);
    expect(templateDraftChanged(opened, { ...opened, isFavorite: true })).toBe(true);
    expect(templateDraftChanged(opened, { ...opened, isHTML: true })).toBe(true);
    expect(templateDraftChanged(null, opened)).toBe(false);
  });

  // No RN renderer in the suite: the wiring, read from the source.
  it('asks on Back, Close and Cancel', () => {
    const src = readFileSync(join(__dirname, '../settings/TemplateSettings.tsx'), 'utf8');
    expect(src).toContain('onRequestClose={requestClose}');
    expect(src.match(/onPress=\{requestClose\}/g)).toHaveLength(2);
  });
});
