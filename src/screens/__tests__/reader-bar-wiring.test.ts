import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('reader bottom bar wiring', () => {
  it('lays the bar out from the slots the user picked, Prev and Next included', () => {
    const src = read('screens/EmailThreadScreen.tsx');
    expect(src).toMatch(/const barSlots = React\.useMemo\(\(\) => readerBarShown\(bottomActions, paged\), \[bottomActions, paged\]\);/);
    expect(src).toMatch(/barSlots\.map\(\(slot, index\) =>/);
    expect(src).not.toMatch(/\{paged && \(\s+<BottomBarButton/);
  });

  it('gives the message the bar\'s space when the bar is empty', () => {
    const src = read('screens/EmailThreadScreen.tsx');
    expect(src).toMatch(/const barVisible = barSlots\.length > 0;/);
    expect(src).toMatch(/const bottomBarHeight = barVisible \? 60 \+ Math\.max\(insets\.bottom, 4\) : insets\.bottom;/);
    expect(src).toMatch(/\{barVisible && kbObstruction === 0 && \(/);
  });

  it('shows reply actions left out of the bar in the toolbar on phones and on wide windows', () => {
    const src = read('screens/EmailThreadScreen.tsx');
    const toolbar = src.slice(src.indexOf('<ReaderActionBar style={styles.toolbarActions}>'));
    const shared = toolbar.slice(0, toolbar.indexOf('{!wideWindow ? ('));
    expect(shared).toContain('relocatedActions.map(');
    expect(src).toMatch(/readerToolbarOptions\(/);
    expect(src).toMatch(/\(embedded \? pageWidth : windowWidth\) - headerLeading/);
    for (const action of ['archive', 'move', 'spam', 'markUnread']) {
      expect(toolbar).toContain(`phoneToolbar.includes('${action}') && (`);
    }
  });

  it('keeps an empty slot as a gap that takes the room of a button', () => {
    const src = read('screens/EmailThreadScreen.tsx');
    expect(src).toMatch(/slot === 'none'\) return <View key=\{`none-\$\{index\}`\} style=\{\[styles\.bottomBarBtn, styles\.growingAction\]\} \/>/);
    expect(src).toMatch(/<ReaderActionBar style=\{\[styles\.bottomBar,/);
  });

  it('offers Prev, Next and nothing for every slot in Layout settings', () => {
    const src = read('components/settings/LayoutSettings.tsx');
    expect(src).toMatch(/READER_BAR_CHOICES\.map\(/);
    expect(src).toMatch(/assignReaderBarSlot\(bottomActions, index, value\)/);
  });
});
