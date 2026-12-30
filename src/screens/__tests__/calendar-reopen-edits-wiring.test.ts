import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Checked on the source: the suite has no React Native renderer.
const src = fs.readFileSync(path.resolve(__dirname, '..', 'CalendarScreen.tsx'), 'utf8');

describe('the editor of a repeating event opens again with the edits', () => {
  it('keeps the stored event next to them, for the next save to compare with', () => {
    expect(src).toMatch(/withLoadedId\(pending\.event, [\s\S]{0,300}setModalEvent\(event\);\s+setModalEdits\(pending\);/);
    expect(src).toMatch(/event=\{modalEvent\}\s+edits=\{modalEdits\}/);
  });

  it('requires an explicit series scope for calendar moves and repeat changes', () => {
    const dialog = fs.readFileSync(path.resolve(__dirname, '../../components/calendar/RecurrenceScopeDialog.tsx'), 'utf8');
    expect(src).toMatch(/seriesOnly=\{pendingAction\?\.kind === 'edit' &&\s*\(!!pendingAction\.updates\.calendarIds \|\| !!pendingAction\.edit\?\.ruleChanged\)/);
    expect(dialog).toContain("!(seriesOnly && opt.value === 'this')");
    expect(dialog).toContain("if (visible) setSelected('this')");
    expect(dialog).toContain('disabled={!valid}');
    expect(dialog).toContain('valid && onSelect(selected)');
  });

  it('scrolls the scope dialog and wraps its buttons on short landscape windows', () => {
    const dialog = fs.readFileSync(path.resolve(__dirname, '../../components/calendar/RecurrenceScopeDialog.tsx'), 'utf8');
    expect(dialog).toMatch(/<ScrollView\s+style=\{styles\.dialog\}\s+contentContainerStyle=\{styles\.content\}/);
    expect(dialog).toContain("maxHeight: '100%'");
    expect(dialog).toContain('flexGrow: 0');
    expect(dialog).toMatch(/footer:\s*\{[\s\S]*?flexWrap:\s*'wrap'/);
  });

  it('comes back when the question is cancelled and when saving failed', () => {
    const cancel = src.slice(src.indexOf('const cancelScope = '), src.indexOf('const handleDeleteFromModal = '));
    expect(cancel).toMatch(/reopenEditor\(pending\);/);
    const select = src.slice(src.indexOf('const handleScopeSelect = '), src.indexOf('const handleSave = '));
    expect(select).toMatch(/saveOfferingWithoutInvitations\(write, /);
    expect(select).toMatch(/onPress: \(\) => \{ void keepEditing\(action\); \}/);
  });
});
