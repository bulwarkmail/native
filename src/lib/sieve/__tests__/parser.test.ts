import { describe, it, expect } from 'vitest';
import { parseScript } from '../parser';
import { generateScript } from '../generator';
import type { FilterRule } from '../types';

function makeRule(overrides: Partial<FilterRule> = {}): FilterRule {
  return {
    id: 'rule-1',
    name: 'Test Rule',
    enabled: true,
    matchType: 'all',
    conditions: [{ field: 'from', comparator: 'contains', value: 'test@example.com' }],
    actions: [{ type: 'move', value: 'Archive' }],
    stopProcessing: false,
    ...overrides,
  };
}

describe('size and attachment tests of other programs with "not"', () => {
  it.each([
    'not size :over 100000',
    'not header :mime :anychild :contains "Content-Disposition" "attachment"',
    'not header :mime :anychild :matches "Content-Disposition" "*.pdf*"',
  ])('keeps %s as raw text instead of showing the opposite', (test) => {
    const [plain] = parseScript(`if ${test.slice(4)} {\n    discard;\n}\n`).rules;
    expect(plain.origin).toBe('external');
    const [negated] = parseScript(`if ${test} {\n    discard;\n}\n`).rules;
    expect(negated.origin).toBe('opaque');
    expect(negated.rawBlock).toContain(test);
  });
});

describe('parseScript', () => {
  it('extracts rules from valid metadata', () => {
    const rules = [makeRule()];
    const script = generateScript(rules);
    const result = parseScript(script);
    expect(result.isOpaque).toBe(false);
    expect(result.rules).toEqual(rules);
  });

  it('parses external rules when no Bulwark metadata is present', () => {
    const result = parseScript('require ["fileinto"];\nif header :contains "From" "x" { fileinto "Y"; }');
    expect(result.isOpaque).toBe(false);
    expect(result.rules).toHaveLength(1);
    expect(result.rules[0].origin).toBe('external');
    expect(result.rules[0].conditions[0]).toMatchObject({ field: 'from', comparator: 'contains', value: 'x' });
    expect(result.rules[0].actions[0]).toEqual({ type: 'move', value: 'Y' });
    expect(result.externalRequires).toContain('fileinto');
  });

  it('returns isOpaque for corrupted JSON', () => {
    const script = '/* @metadata:begin\n{not valid json\n@metadata:end */';
    const result = parseScript(script);
    expect(result.isOpaque).toBe(true);
    expect(result.rules).toEqual([]);
  });

  it('returns isOpaque for a metadata version it does not know', () => {
    const script = '/* @metadata:begin\n{"version":3,"rules":[]}\n@metadata:end */';
    const result = parseScript(script);
    expect(result.isOpaque).toBe(true);
    expect(result.rules).toEqual([]);
  });

  // Webmail 1.13+ writes version 2 once a rule has a period or the vacation
  // card forwards or narrows its recipients (#1152).
  it('reads version 2 metadata as its own', () => {
    const script = '/* @metadata:begin\n{"version":2,"rules":[]}\n@metadata:end */';
    const result = parseScript(script);
    expect(result.isOpaque).toBe(false);
    expect(result.rules).toEqual([]);
  });

  it('keeps a rule period and the vacation forwarding and audience through a save', () => {
    const rule = makeRule({ activeFrom: '2026-11-02T07:00:00.000Z', activeUntil: '2026-11-13T17:30:00.000Z' });
    const vacationForward = { enabled: true, to: 'backup@example.org', keepCopy: true, activeUntil: '2026-11-14T00:00:00.000Z' };
    const vacationAudience = { only: 'external' as const, domains: ['example.org'] };
    const script = generateScript([rule], undefined, { includeVacation: true, vacationForward, vacationAudience });
    expect(script).toContain('{"version":2,');
    const parsed = parseScript(script);
    expect(parsed.isOpaque).toBe(false);
    expect(parsed.rules[0]).toMatchObject({ activeFrom: rule.activeFrom, activeUntil: rule.activeUntil });
    expect(parsed.vacationForward).toEqual(vacationForward);
    expect(parsed.vacationAudience).toEqual(vacationAudience);
    expect(generateScript(parsed.rules, parsed.vacation, {
      includeVacation: parsed.includeVacation,
      vacationForward: parsed.vacationForward,
      vacationAudience: parsed.vacationAudience,
    })).toBe(script);
  });

  it('treats a script with an unreadable rule period as hand-edited', () => {
    const script = '/* @metadata:begin\n' + JSON.stringify({ version: 2, rules: [makeRule({ activeFrom: 'next monday' })] }) + '\n@metadata:end */';
    expect(parseScript(script).isOpaque).toBe(true);
  });

  // #1153: the comment collapses the run of spaces; compared as written the
  // rule came back as someone else's, one more copy on every save.
  it('matches a rule whose name has a run of spaces to its comment', () => {
    const script = generateScript([makeRule({ name: 'Foo  Bar\tBaz' })]);
    expect(script).toContain('# Rule: Foo Bar Baz');
    const parsed = parseScript(script);
    expect(parsed.rules).toHaveLength(1);
    expect(parsed.rules[0].origin).toBeUndefined();
  });

  it('returns isOpaque for empty metadata block', () => {
    const script = '/* @metadata:begin\n\n@metadata:end */';
    const result = parseScript(script);
    expect(result.isOpaque).toBe(true);
    expect(result.rules).toEqual([]);
  });

  it('returns isOpaque for missing rules array', () => {
    const script = '/* @metadata:begin\n{"version":1}\n@metadata:end */';
    const result = parseScript(script);
    expect(result.isOpaque).toBe(true);
    expect(result.rules).toEqual([]);
  });

  it('returns isOpaque for invalid rule objects', () => {
    const script = '/* @metadata:begin\n{"version":1,"rules":[{"id":"x"}]}\n@metadata:end */';
    const result = parseScript(script);
    expect(result.isOpaque).toBe(true);
    expect(result.rules).toEqual([]);
  });

  it('handles metadata with extra whitespace', () => {
    const rules = [makeRule()];
    const json = JSON.stringify({ version: 1, rules });
    const script = `/* @metadata:begin\n   ${json}   \n@metadata:end */\n\nrequire ["fileinto"];`;
    const result = parseScript(script);
    expect(result.isOpaque).toBe(false);
    expect(result.rules).toEqual(rules);
  });

  it('handles script with only metadata block', () => {
    const rules = [makeRule({ enabled: false })];
    const json = JSON.stringify({ version: 1, rules });
    const script = `/* @metadata:begin\n${json}\n@metadata:end */`;
    const result = parseScript(script);
    expect(result.isOpaque).toBe(false);
    expect(result.rules).toEqual(rules);
  });

  it('returns isOpaque for missing end marker', () => {
    const script = '/* @metadata:begin\n{"version":1,"rules":[]}';
    const result = parseScript(script);
    expect(result.isOpaque).toBe(true);
  });

  it('treats an empty string as an empty, editable script (not opaque)', () => {
    const result = parseScript('');
    expect(result.isOpaque).toBe(false);
    expect(result.rules).toEqual([]);
  });

  describe('round-trip', () => {
    it('preserves complex rules through generate → parse', () => {
      const rules: FilterRule[] = [
        makeRule({ id: '1', name: 'Newsletter', enabled: true, stopProcessing: true }),
        makeRule({
          id: '2',
          name: 'VIP',
          matchType: 'any',
          conditions: [
            { field: 'from', comparator: 'is', value: 'boss@company.com' },
            { field: 'from', comparator: 'is', value: 'ceo@company.com' },
          ],
          actions: [{ type: 'star' }, { type: 'mark_read' }],
        }),
        makeRule({ id: '3', name: 'Disabled', enabled: false }),
      ];
      const script = generateScript(rules);
      const result = parseScript(script);
      expect(result.isOpaque).toBe(false);
      expect(result.rules).toEqual(rules);
    });

    it('preserves rules with special characters', () => {
      const rules = [makeRule({
        conditions: [{ field: 'subject', comparator: 'contains', value: 'say "hello" \\ world' }],
        actions: [{ type: 'move', value: 'My "Folder"' }],
      })];
      const script = generateScript(rules);
      const result = parseScript(script);
      expect(result.rules).toEqual(rules);
    });

    it('preserves all action types', () => {
      const rules = [makeRule({
        actions: [
          { type: 'move', value: 'Folder' },
          { type: 'copy', value: 'Backup' },
          { type: 'forward', value: 'fwd@x.com' },
          { type: 'mark_read' },
          { type: 'star' },
          { type: 'add_label', value: 'Tag' },
          { type: 'keep' },
        ],
      })];
      const script = generateScript(rules);
      const result = parseScript(script);
      expect(result.rules).toEqual(rules);
    });

    it('reads a webmail "Keep in inbox" rule back as keep and saves it unchanged (#1027)', () => {
      // What the webmail writes since 62465e1e: the action stays `keep` in the
      // metadata, but the Sieve block files into INBOX explicitly.
      const rule = makeRule({
        id: 'allow',
        name: 'Allow boss',
        conditions: [{ field: 'from', comparator: 'is', value: 'boss@example.com' }],
        actions: [{ type: 'keep' }],
        stopProcessing: true,
      });
      const webScript = [
        '/* @metadata:begin',
        JSON.stringify({ version: 1, rules: [rule] }),
        '@metadata:end */',
        '',
        'require ["fileinto"];',
        '',
        '# Rule: Allow boss',
        'if header :is "From" "boss@example.com" {',
        '    fileinto "INBOX";',
        '    stop;',
        '}',
        '',
      ].join('\n');

      const result = parseScript(webScript);
      expect(result.isOpaque).toBe(false);
      expect(result.rules).toEqual([rule]);
      expect(generateScript(result.rules, result.vacation, { externalRequires: result.externalRequires }))
        .toBe(webScript);
    });
  });

  describe('a hand-written script with an auto-reply', () => {
    const save = (script: string) => {
      const parsed = parseScript(script);
      expect(parsed.isOpaque).toBe(false);
      return generateScript([makeRule(), ...parsed.rules.filter((r) => r.id !== 'rule-1')], parsed.vacation, {
        externalRequires: parsed.externalRequires,
      });
    };

    it.each([
      ['a forward next to it', 'redirect :copy "me@example.org";\nvacation "Away";', ['redirect :copy "me@example.org";', 'vacation "Away";']],
      ['its other arguments', 'vacation :days 3 :addresses ["a@example.org"] :from "b@example.org" :handle "h" :subject "S" "Away";', [
        'vacation :days 3 :addresses ["a@example.org"] :from "b@example.org" :handle "h" :subject "S" "Away";',
      ]],
      ['a text over several lines', 'vacation text:\nAway; back soon\n.\n;', ['vacation text:\nAway; back soon\n.\n;']],
      ['its comments', '# Vacation auto-reply\nvacation :days 3 "Away";', ['# Vacation auto-reply\nvacation :days 3 "Away";']],
      ['a reply that is not plain text', 'vacation :mime "Content-Type: text/html\n\n<b>Away</b>";', ['<b>Away</b>']],
    ])('keeps %s on every save', (_name, body, kept) => {
      const once = save(`require ["vacation", "copy"];\n${body}\n`);
      const twice = save(once);
      for (const text of kept) {
        expect(once).toContain(text);
        expect(twice).toContain(text);
      }
      expect(twice).toMatch(/^require \[.*"vacation".*\];$/m);
    });

    it('still reads one that is only a subject and a text', () => {
      const mime = 'Content-Type: text/plain; charset=\\"utf-8\\"\r\nContent-Transfer-Encoding: 7bit\r\n\r\nBack \\"soon\\"\r\n';
      expect(parseScript(`require ["vacation"];\n\nvacation :mime :subject "Away" "${mime}";\nkeep;\n`)).toMatchObject({
        rules: [], isOpaque: false, vacation: { isEnabled: true, subject: 'Away', textBody: 'Back "soon"' },
      });
    });
  });

  describe('text around the rules', () => {
    // A save on top of what the script holds, then another one.
    const saveTwice = (script: string, options: Parameters<typeof generateScript>[2] = {}) => {
      const save = (from: string, own: FilterRule[]) => {
        const parsed = parseScript(from);
        expect(parsed.isOpaque).toBe(false);
        return generateScript([...own, ...parsed.rules], parsed.vacation, { externalRequires: parsed.externalRequires, ...options });
      };
      const once = save(script, parseScript(script).rules.some((r) => !r.origin) ? [] : [makeRule()]);
      const twice = save(once, []);
      expect(twice).toBe(once);
      return twice;
    };
    const OFF = '# Rule: Test Rule\n# if header :is "Subject" "x" {\n#     discard;\n# }';

    it.each([
      ['above the require, before a rule', `${OFF}\nrequire ["fileinto"];\n\nif header :is "Subject" "y" {\n    fileinto "Y";\n}\n`, 'fileinto "Y";'],
      ['above the require of an auto-reply', `${OFF}\nrequire ["vacation"];\nvacation "Away";\n`, 'vacation "Away";'],
      ['that is all there is', `${OFF}\n`, ''],
    ])('keeps a rule that is commented out %s', (_name, script, kept) => {
      const saved = saveTwice(script);
      expect(saved).toContain(OFF);
      expect(saved).toContain(kept);
    });

    it("keeps comments behind Bulwark's own rules and what stands above the metadata", () => {
      const own = generateScript([makeRule()]);
      expect(saveTwice(`${own}\n${OFF}\n`)).toContain(OFF);
      const saved = saveTwice(`require ["imap4flags"];\nredirect "me@example.org";\n${own}`);
      expect(saved).toContain('redirect "me@example.org";');
      expect(saved).toContain('"imap4flags"');
      expect(saved.match(/# Rule: Test Rule/g)).toHaveLength(1);
    });

    it("keeps a hand-written auto-reply next to the include of the server's own", () => {
      const reply = '# Vacation auto-reply\nvacation :days 3 "Away";';
      const saved = saveTwice(`require ["vacation"];\n${reply}\n`, { includeVacation: true });
      expect(saved).toContain(reply);
      expect(saved.match(/^include /gm)).toHaveLength(1);
    });
  });

  describe('validation edge cases', () => {
    it('returns isOpaque when rule has non-string id', () => {
      const script = `/* @metadata:begin\n${JSON.stringify({ version: 1, rules: [{ id: 123, name: 'x', enabled: true, matchType: 'all', conditions: [{ field: 'from', comparator: 'contains', value: 'a' }], actions: [{ type: 'keep' }], stopProcessing: false }] })}\n@metadata:end */`;
      expect(parseScript(script).isOpaque).toBe(true);
    });

    it('returns isOpaque when rule has non-boolean enabled', () => {
      const script = `/* @metadata:begin\n${JSON.stringify({ version: 1, rules: [{ id: '1', name: 'x', enabled: 'yes', matchType: 'all', conditions: [{ field: 'from', comparator: 'contains', value: 'a' }], actions: [{ type: 'keep' }], stopProcessing: false }] })}\n@metadata:end */`;
      expect(parseScript(script).isOpaque).toBe(true);
    });

    it('returns isOpaque when rule has invalid matchType', () => {
      const script = `/* @metadata:begin\n${JSON.stringify({ version: 1, rules: [{ id: '1', name: 'x', enabled: true, matchType: 'none', conditions: [{ field: 'from', comparator: 'contains', value: 'a' }], actions: [{ type: 'keep' }], stopProcessing: false }] })}\n@metadata:end */`;
      expect(parseScript(script).isOpaque).toBe(true);
    });

    it('returns isOpaque when condition missing value', () => {
      const script = `/* @metadata:begin\n${JSON.stringify({ version: 1, rules: [{ id: '1', name: 'x', enabled: true, matchType: 'all', conditions: [{ field: 'from', comparator: 'contains' }], actions: [{ type: 'keep' }], stopProcessing: false }] })}\n@metadata:end */`;
      expect(parseScript(script).isOpaque).toBe(true);
    });

    it('returns isOpaque when action missing type', () => {
      const script = `/* @metadata:begin\n${JSON.stringify({ version: 1, rules: [{ id: '1', name: 'x', enabled: true, matchType: 'all', conditions: [{ field: 'from', comparator: 'contains', value: 'a' }], actions: [{ value: 'Inbox' }], stopProcessing: false }] })}\n@metadata:end */`;
      expect(parseScript(script).isOpaque).toBe(true);
    });

    it('accepts valid empty rules array', () => {
      const script = `/* @metadata:begin\n${JSON.stringify({ version: 1, rules: [] })}\n@metadata:end */`;
      const result = parseScript(script);
      expect(result.isOpaque).toBe(false);
      expect(result.rules).toEqual([]);
    });

    it('reads "starts with" and "ends with" back as typed without the metadata', () => {
      const conditions: FilterRule['conditions'] = [
        { field: 'subject', comparator: 'ends_with', value: '?' },
        { field: 'subject', comparator: 'starts_with', value: ['a*b\\c', 'why?'] },
        { field: 'body', comparator: 'starts_with', value: '*** SPAM' },
        { field: 'subject', comparator: 'matches', value: 'a?b*' },
      ];
      const script = generateScript([makeRule({ name: 'Q', conditions })]);
      expect(script).toContain('"*\\\\?"');
      const external = parseScript(script.slice(script.indexOf('# Rule: Q')));
      expect(external.rules[0].conditions).toEqual(conditions);
    });

    it('preserves all comparator types through round-trip', () => {
      const comparators = ['contains', 'not_contains', 'is', 'not_is', 'starts_with', 'ends_with', 'matches'] as const;
      const rules = comparators.map((comparator, i) => makeRule({
        id: `r${i}`,
        name: `Rule ${comparator}`,
        conditions: [{ field: 'from', comparator, value: 'test' }],
      }));
      const script = generateScript(rules);
      const result = parseScript(script);
      expect(result.isOpaque).toBe(false);
      expect(result.rules).toEqual(rules);
    });

    it('preserves size comparators through round-trip', () => {
      const rules = [
        makeRule({ id: 'r1', conditions: [{ field: 'size', comparator: 'greater_than', value: '1000' }], actions: [{ type: 'discard' }] }),
        makeRule({ id: 'r2', conditions: [{ field: 'size', comparator: 'less_than', value: '500' }], actions: [{ type: 'keep' }] }),
      ];
      const script = generateScript(rules);
      const result = parseScript(script);
      expect(result.rules).toEqual(rules);
    });

    it('preserves header field with custom headerName', () => {
      const rules = [makeRule({
        conditions: [{ field: 'header', comparator: 'contains', value: 'test', headerName: 'X-My-Header' }],
      })];
      const script = generateScript(rules);
      const result = parseScript(script);
      expect(result.rules).toEqual(rules);
    });
  });
});
