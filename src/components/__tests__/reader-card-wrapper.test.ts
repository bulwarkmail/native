import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Opening a message in a conversation: the opened card was rendered bare
// while the conversation loaded, then wrapped in a View (to scroll it into
// view) once it arrived. The changed element type remounted the card, so its
// WebView loaded the body a second time and the page flashed. Every card now
// sits in the same wrapper. No React Native renderer in the test env, so
// this checks the wiring.

const src = fs.readFileSync(path.resolve(__dirname, '..', '..', 'screens/EmailThreadScreen.tsx'), 'utf8');
const cards = src.slice(src.indexOf('{members.map((m) => {'), src.indexOf('<View style={styles.quickReplySlot}>'));

describe('reader conversation cards', () => {
  it('keeps every card in the same wrapper so the opened one is not remounted', () => {
    expect(cards).not.toMatch(/\?\s*\(\s*<View[^>]*>\{card\}<\/View>\s*\)\s*:\s*card;/);
    expect(cards).toMatch(/return \(\s*<View\s+key=\{m\.id\}/);
    expect(cards).toMatch(/onLayout=\{conversation && m\.id === firstOpenId\s*\?/);
  });
});
