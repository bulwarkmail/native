import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { editorValueFromRule, isSimpleRecurrenceRule, numberFromField, ruleInOpenEditor } from '../../../lib/recurrence';

// Checked on the source: the suite has no React Native renderer.
const editor = fs.readFileSync(path.resolve(__dirname, '../RecurrenceEditor.tsx'), 'utf8');
const modal = fs.readFileSync(path.resolve(__dirname, '../EventModal.tsx'), 'utf8');

describe('a number typed in the custom repeat editor', () => {
  it('counts while the keyboard is still up', () => {
    const input = editor.slice(editor.indexOf('function NumberInput'), editor.indexOf('export function RecurrenceEditor'));
    expect(input).toMatch(/onChangeText=\{\(typed\) => \{\s*setText\(typed\);\s*onChange\(numberFromField\(typed, min, max\)\);\s*\}\}/);
  });

  it('stays within the range of its field', () => {
    expect(numberFromField('2', 1, 999)).toBe(2);
    expect(numberFromField('40', 1, 31)).toBe(31);
    expect(numberFromField('0', 1, 31)).toBe(1);
    expect(numberFromField('', 1, 31)).toBe(1);
  });
});

describe('a custom repeat still open when the event is saved', () => {
  const monday = new Date(2026, 10, 2, 10);

  it('keeps time filters and every rule of an untouched custom repeat', () => {
    for (const timing of [{ byHour: [9, 17] }, { byMinute: [15] }, { bySecond: [30] }]) {
      expect(isSimpleRecurrenceRule({ frequency: 'daily', ...timing })).toBe(false);
    }
    expect(isSimpleRecurrenceRule({ frequency: 'daily', interval: 1, byHour: [] })).toBe(true);
    expect(modal).toContain('event?.recurrenceRules?.length === 1');
    expect(modal).toContain('chosenRule === shownRules?.[0] ? shownRules');
  });

  it('is the rule set up in it', () => {
    const opened = editorValueFromRule(null, monday);
    expect(ruleInOpenEditor(null, opened, opened, monday)).toMatchObject({ frequency: 'weekly', byDay: [{ day: 'mo' }] });
    expect(ruleInOpenEditor(null, opened, { ...opened, weekDays: ['mo', 'th'] }, monday).byDay)
      .toEqual([{ day: 'mo' }, { day: 'th' }]);
  });

  it('leaves a rule that was only looked at as it is', () => {
    // The last weekday of the month, which the editor has no field for.
    const rule = {
      frequency: 'monthly', byDay: ['mo', 'tu', 'we', 'th', 'fr'].map((day) => ({ day })), bySetPosition: [-1],
    };
    const opened = editorValueFromRule(rule, monday);
    expect(ruleInOpenEditor(rule, opened, opened, monday)).toBe(rule);
    expect(ruleInOpenEditor(rule, opened, { ...opened, interval: 2 }, monday).interval).toBe(2);
  });

  it('leaves a monthly repeat monthly until something is changed', () => {
    const monthly = { frequency: 'monthly', interval: 1 };
    const opened = editorValueFromRule(monthly, monday);
    expect(opened.frequency).toBe('monthly');
    expect(ruleInOpenEditor(monthly, opened, opened, monday)).toBe(monthly);
    expect(modal).toMatch(/recurrenceFromOption\(recurrence\)\?\.\[0\] \?\? null/);
    expect(modal).toMatch(/rule=\{ruleToEdit\}/);
    // Done as well.
    expect(editor).toMatch(/onSave\(ruleInOpenEditor\(rule, opened, value, eventStart\)\)/);
  });

  it('counts for Save and for the question before closing', () => {
    expect(modal).toMatch(/const editedRule = recurrenceEditorOpen && openRule !== ruleToEdit \? openRule : null;/);
    expect(modal).toMatch(/recurrence: chosenRecurrence, customRule: chosenRule,/);
    const save = modal.slice(modal.indexOf('const handleSave'), modal.indexOf('const handleDelete'));
    expect(save).toMatch(/chosenRecurrence === 'custom'\s*\? chosenRule/);
  });
});
