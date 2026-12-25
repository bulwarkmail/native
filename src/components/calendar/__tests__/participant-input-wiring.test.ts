import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Checked on the source: the suite has no React Native renderer.
const source = fs.readFileSync(path.resolve(__dirname, '../ParticipantInput.tsx'), 'utf8');
const editor = fs.readFileSync(path.resolve(__dirname, '../EventModal.tsx'), 'utf8');

describe('ParticipantInput wiring', () => {
  it('offers no system autofill in the participant address field, as the composer\u2019s fields do', () => {
    const input = source.slice(source.indexOf('<TextInput'), source.indexOf('/>', source.indexOf('<TextInput')));
    expect(input).toMatch(/autoComplete="off"/);
    expect(input).toMatch(/importantForAutofill="no"/);
    expect(input).toMatch(/textContentType="none"/);
  });

  it('saves the event with the address still in the field', () => {
    const save = editor.slice(editor.indexOf('const handleSave'), editor.indexOf('const handleDelete'));
    expect(save).toMatch(/const invitees = attendeesWithTyped\(attendees, participantDraft\);/);
    expect(save).toMatch(/participantFieldsToSave\(event, invitees, \{/);
    expect(save).toMatch(/edit: \{ attendees: invitees,/);
  });
});
