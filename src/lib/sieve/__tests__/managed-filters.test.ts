import { describe, expect, it } from 'vitest';
import {
  findServerVacationScript,
  generateScript,
  isManagedScriptName,
  isServerVacationScript,
  vacationScriptToInclude,
} from '../generator';
import { parseScript } from '../parser';
import { extractServerRules, SERVER_RULES_BEGIN, SERVER_RULES_END } from '../server-rules';
import type { FilterRule } from '../types';

const sampleRule: FilterRule = {
  id: 'r1',
  name: 'Invoices',
  enabled: true,
  matchType: 'all',
  conditions: [{ field: 'subject', comparator: 'contains', value: 'Invoice' }],
  actions: [{ type: 'move', value: 'Finance' }],
  stopProcessing: false,
};

describe('managed scripts and server rules (Stalwart 1.2+)', () => {
  it('recognises managed (case-insensitive) and legacy vacation as server-owned scripts', () => {
    expect(isManagedScriptName('managed')).toBe(true);
    expect(isManagedScriptName('Managed')).toBe(true);
    expect(isManagedScriptName('vacation')).toBe(false);
    expect(isServerVacationScript('vacation')).toBe(true);
    expect(isServerVacationScript('managed')).toBe(true);
    expect(isServerVacationScript('filters')).toBe(false);
  });

  it('prefers managed over legacy vacation and migrates existing includes on save', () => {
    const scripts = [
      { name: 'vacation', isActive: false },
      { name: 'Managed', isActive: false },
    ];
    expect(findServerVacationScript(scripts)?.name).toBe('Managed');
    expect(vacationScriptToInclude(scripts, { includeVacation: true, vacationScriptName: 'vacation' })).toBe('Managed');
    expect(vacationScriptToInclude([{ name: 'vacation', isActive: true }], { includeVacation: true })).toBe('vacation');
  });

  it('extracts and re-emits the server rules region ahead of vacation and user rules verbatim', () => {
    const serverRules = 'include :personal :optional "host-rules";';
    const script = generateScript([sampleRule], undefined, {
      serverRules,
      includeVacation: true,
      vacationScriptName: 'managed',
      vacationAudience: { only: 'internal', domains: ['example.org'] },
      vacationAudienceIdle: true,
      externalRequires: ['include'],
    });
    expect(script).toContain(SERVER_RULES_BEGIN);
    expect(script).toContain(serverRules);
    expect(script).toContain(SERVER_RULES_END);
    expect(script.indexOf(SERVER_RULES_BEGIN)).toBeLessThan(script.indexOf('# Vacation auto-reply'));
    expect(script.indexOf('# Vacation auto-reply')).toBeLessThan(script.indexOf('# Rule: Invoices'));
    // Idle audience keeps the managed include unconditional so server rules run for every sender.
    expect(script).toContain('# Vacation auto-reply\ninclude :personal :optional "managed";');

    const parsed = parseScript(script);
    expect(parsed.isOpaque).toBe(false);
    expect(parsed.serverRules).toBe(serverRules);
    expect(parsed.includeVacation).toBe(true);
    expect(parsed.vacationScriptName).toBe('managed');
    expect(parsed.vacationAudienceIdle).toBe(true);
    expect(parsed.rules.filter((r) => r.origin === 'external')).toHaveLength(0);
  });

  it('ignores server rules markers embedded inside quoted strings', () => {
    const script = [
      'require ["fileinto"];',
      `if header :contains "Subject" "\n${SERVER_RULES_BEGIN}\ninclude \\"evil\\";\n${SERVER_RULES_END}\n" {`,
      '    fileinto "Notes";',
      '}',
    ].join('\n');
    const extracted = extractServerRules(script);
    expect(extracted.serverRules).toBe('');
    expect(extracted.cleaned).toBe(script);
  });
});
