import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The suite has no React Native renderer: the contact form's save, read from
// its source.
const source = fs.readFileSync(path.resolve(__dirname, '..', 'ContactFormScreen.tsx'), 'utf8').replace(/\r\n/g, '\n');
const save = source.slice(source.indexOf('const handleSave'), source.indexOf('const existingName'));

describe('saving the contact form', () => {
  it('moves an edited contact to the address book that was picked', () => {
    expect(save).toMatch(/const from = filledForm\.current\?\.addressBookId;\n\s+if \(from && form\.addressBookId !== from\) \{/);
    const updated = save.indexOf('await updateContact(existing.id, patch, options)');
    expect(updated).toBeGreaterThan(-1);
    expect(save.indexOf('await moveContactsToAddressBook([existing.id], form.addressBookId)')).toBeGreaterThan(updated);
  });
});
