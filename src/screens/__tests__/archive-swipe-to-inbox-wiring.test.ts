import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('Archive swipe inside the Archive folder', () => {
  it('labels the band Move to Inbox and moves the row to Inbox in a folder list', () => {
    const src = read('screens/EmailListScreen.tsx');
    expect(src).toMatch(/const archiveOpen = archiveMailboxId != null && currentMailboxId === archiveMailboxId && inboxMailboxId != null\s+&& \(rowScope === 'current' \|\| rowScope === archiveMailboxId\);/);
    expect(src).toMatch(/const inArchive = archiveOpen && !item\.jmapAccountId;/);
    expect(src).toMatch(/\(\{ unread, starred, pinned, inJunk, inArchive \}\)/);
    expect(src).toMatch(/archiveOpen=\{archiveOpen\}/);
    expect(src).toMatch(/if \(archiveOpen && inboxMailboxId && !email\.jmapAccountId\) \{\s+reportFailure\(leave\(moveEmailsToMailbox\(idsForRow\(id\), inboxMailboxId\)\)\);\s+\} else if \(currentMailboxId !== archiveMailboxId\) \{/);
  });

  it('labels the band Move to Inbox and moves the row to Inbox in All Archive', () => {
    const src = read('screens/UnifiedInboxScreen.tsx');
    expect(src).toMatch(/inJunk: role === 'junk', inArchive: role === 'archive' \}/);
    expect(src).toMatch(/case 'archive':\s+if \(!archiveEnabled\) break;\s+if \(role === 'archive'\) toInbox\(\[email\]\);\s+else void archive\(\[email\]\);/);
    expect(src).toMatch(/const toInbox = \(targets: UnifiedEmail\[\]\) => \{\s+removeRows\(targets\);\s+moveUnifiedEmails\(targets, 'inbox', \{ from: 'archive' \}\)\.catch\(fail\);/);
  });
});
