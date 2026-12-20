import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('ComposeScreen recipient input single-line (#235)', () => {
  it('renders a single-line ellipsized placeholder overlay so long hints do not wrap and clip on Android', () => {
    const src = read('screens/ComposeScreen.tsx');
    expect(src).toMatch(/style=\{styles\.recipientInputWrap\}/);
    expect(src).toMatch(/style=\{styles\.recipientPlaceholder\}\s+numberOfLines=\{1\}\s+ellipsizeMode="tail"/);
    expect(src).toMatch(/multiline=\{false\}\s+numberOfLines=\{1\}\s+accessibilityLabel=\{label\}\s+accessibilityHint=\{placeholder\}/);
    expect(src).toMatch(/recipientInputWrap:\s*\{\s*flexGrow:\s*1,\s*flexShrink:\s*1,/);
  });
});
