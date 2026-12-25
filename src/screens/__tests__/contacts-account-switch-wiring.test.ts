import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Contact ids repeat across the accounts of a server, so an account switch
// lets go of what was ticked or opened. No React Native renderer in the test
// env, so this checks the wiring.

const read = (name: string) => fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8');

describe('contacts on an account switch', () => {
  it('drops the ticked contacts and their open sheets', () => {
    const effect = /React\.useEffect\(\(\) => \{([^}]*)\}, \[mailAccountId\]\);/.exec(read('ContactsScreen.tsx'))?.[1] ?? '';
    expect(effect).toContain('setSelection(new Set())');
    expect(effect).toContain('setConfirmBulkDelete(false)');
    expect(effect).toContain('setMoveSheetOpen(false)');
  });

  it('closes the contact open beside the list', () => {
    expect(read('ContactsTab.tsx')).toMatch(/React\.useEffect\(\(\) => setOpen\(null\), \[mailAccountId\]\);/);
  });
});
