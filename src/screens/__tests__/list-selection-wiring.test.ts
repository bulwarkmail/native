import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// What the mail list's selection and move sheet act on. No React Native
// renderer in the test env, so this checks the wiring.

const src = fs.readFileSync(path.resolve(__dirname, '..', 'EmailListScreen.tsx'), 'utf8').replace(/\r\n/g, '\n');

describe('mail list selection', () => {
  it('ends with the account, the search and the filters as well as with the folder', () => {
    // Stalwart gives every account's Inbox the same id, and a filter can list another account's folder.
    expect(src).toMatch(/setSelectedIds\(new Set\(\)\);\n\s+setPendingMoveId\(null\);\n\s+setBatchMoveOpen\(false\);\n\s+setTagSheetOpen\(false\);[\s\S]{0,260}\}, \[viewKey\]\);/);
  });

  it('moves by the conversation rule, so a draft reply stays in Drafts', () => {
    expect(src).toMatch(/const ids = selectionMessages\(selectedEmails, 'move', rowWhere, disableThreading\)\.map\(rowKeyOf\);\n\s+setBatchMoveOpen\(false\);/);
    expect(src).toMatch(/const ids = idsForRow\(id, 'move'\);/);
  });
});
