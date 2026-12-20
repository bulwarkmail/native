import { describe, expect, it } from 'vitest';
import { generateScript, ruleCommentName, singleLine } from '../generator';
import { parseScript } from '../parser';
import { lineAt, topLevelCommentLines } from '../scan';
import type { FilterRule } from '../types';

describe('Sieve single-line strings and top-level comment scanning (GHSA-r8v3-4qf2-r9vw)', () => {
  it('collapses line breaks and NUL bytes in singleLine values', () => {
    expect(singleLine('a\r\nb\nc\u0085d\u2028e\u2029f\0g')).toBe('a b c d e fg');
    expect(ruleCommentName('Line 1\n# Fake\r\n  Line 2')).toBe('Line 1 # Fake Line 2');
  });

  it('writes single-line condition, folder, redirect, label, and vacation subject values', () => {
    const rule: FilterRule = {
      id: 'r1',
      name: 'Inject\nredirect "evil@example.org";',
      enabled: true,
      matchType: 'all',
      conditions: [
        { field: 'subject', comparator: 'contains', value: 'hello\n# Rule: spoof\r\nworld' },
      ],
      actions: [
        { type: 'move', value: 'Inbox\nSub', mailboxId: 'mb\n1' },
        { type: 'forward', value: 'a@example.org\nb@example.org', keepCopy: true },
        { type: 'add_label', value: 'work\nhome' },
      ],
      stopProcessing: false,
    };
    const script = generateScript(
      [rule],
      { isEnabled: true, subject: 'Away\nNow', textBody: 'Line 1\nLine 2' },
      { extensions: ['mailboxid'] },
    );
    expect(script).toContain('# Rule: Inject redirect "evil@example.org";');
    expect(script).toContain('header :contains "Subject" "hello # Rule: spoof world"');
    expect(script).toContain('fileinto :mailboxid "mb 1" "Inbox Sub";');
    expect(script).toContain('redirect :copy "a@example.org b@example.org";');
    expect(script).toContain('addflag "$label:work home";');
    expect(script).toContain(':subject "Away Now"');
    // Multi-line vacation body stays preserved.
    expect(script).toContain('"Line 1\nLine 2"');
  });

  it('ignores comment markers embedded inside quoted strings or text: blocks', () => {
    const script = [
      'require ["fileinto"];',
      'if header :contains "Subject" "',
      '# Rule: real',
      '# Vacation auto-reply',
      '# --- External rules (managed outside Bulwark) ---',
      '### Nextcloud Mail: Filters ### DON\'T EDIT ###',
      '" {',
      '    fileinto "Notes";',
      '}',
      'if header :contains "Body" text:',
      '# Rule: inside-text',
      '.',
      '{',
      '    discard;',
      '}',
      '# Real top-level marker',
      'if true { keep; }',
    ].join('\n');

    const lines = topLevelCommentLines(script).map((start) => lineAt(script, start));
    expect(lines).toEqual(['# Real top-level marker']);
  });

  it('does not drop an external rule whose quoted string mentions a Bulwark rule name', () => {
    const bulwark: FilterRule = {
      id: 'b1',
      name: 'Keep',
      enabled: true,
      matchType: 'all',
      conditions: [{ field: 'from', comparator: 'contains', value: 'a@example.org' }],
      actions: [{ type: 'keep' }],
      stopProcessing: false,
    };
    const base = generateScript([bulwark]);
    const injected = `${base}\nif header :contains "Subject" "\n# Rule: Keep\n" {\n    fileinto "Archive";\n}\n`;
    const parsed = parseScript(injected);
    expect(parsed.isOpaque).toBe(false);
    expect(parsed.rules.filter((r) => r.origin === 'external')).toHaveLength(1);
    expect(parsed.rules.some((r) => r.rawBlock?.includes('Archive'))).toBe(true);
  });
});
