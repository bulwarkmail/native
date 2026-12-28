import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/locale-store', () => ({
  useLocaleStore: { getState: () => ({ t: (_key: string, fallback: string) => fallback }) },
}));

import { askedInView, ViewMovedError } from '../asked-in-view';

const source = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n');

describe('a question about rows of one list', () => {
  it('stops, and says so, when another list is open by the time of the answer', async () => {
    let shown = 'shared';
    let answer!: (yes: boolean) => void;
    const deleting = askedInView(new Promise((resolve) => { answer = resolve; }), () => shown === 'shared');
    shown = 'own';
    answer(true);
    await expect(deleting).rejects.toThrow(ViewMovedError);
    await expect(deleting).rejects.toThrow('Not changed: another folder was opened in the meantime.');
  });

  it('goes ahead in the same list, and is quiet after a no', async () => {
    await expect(askedInView(Promise.resolve(true), () => true)).resolves.toBe(true);
    await expect(askedInView(Promise.resolve(false), () => false)).resolves.toBe(false);
  });

  it('drops a swipe that ends after another list was opened, and says so', () => {
    const list = source('screens/EmailListScreen.tsx');
    expect(list).toMatch(/<EmailListItem\s+key=\{viewKey\}/);
    expect(list).toMatch(/if \(!viewStillShown\(\)\) \{\s+if \(action !== 'none'\) toast\.info\(new ViewMovedError\(\)\.message\);\s+return;\s+\}\s+handleSwipeActionRef\.current\(id, action\)/);
  });

  it('is how the mail list asks, for a swipe and for the selection', () => {
    const list = source('screens/EmailListScreen.tsx');
    expect(list.match(/askedInView\(question, viewStillShown\)/g)).toHaveLength(2);
    expect(list.match(/askedInView\(confirmMailRemoval\('archive', ids\.length, t\), viewStillShown\)/g)).toHaveLength(2);
    expect(list.match(/confirm(?:PermanentDelete|MailRemoval)\(/g)).toHaveLength(6);
  });
});

describe('what is chosen in a list goes with the list', () => {
  it('archives and marks read from the viewer only in the account it was opened in', () => {
    const viewer = source('screens/EmailThreadScreen.tsx');
    expect(viewer).toMatch(/const login = signedInLogin\(\);\n\s+void confirmMailRemoval\('archive'[\s\S]{0,120}assertSignedIn\(login\);/);
    expect(viewer).toMatch(/if \(useEmailStore\.getState\(\)\.activeAccountId !== account\) return;/);
  });

  it('opens a row, and its attachments, in the account of the folder it is listed from', () => {
    expect(source('screens/MailTab.tsx')).toMatch(/jmapAccountId: accountIdOfRow\(email\)/);
    expect(source('components/email/ListAttachmentChips.tsx')).toMatch(/useEmailStore\(\(s\) => listedAccountId\(s\)\)/);
  });
});
