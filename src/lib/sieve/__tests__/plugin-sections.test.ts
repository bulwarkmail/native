import { describe, expect, it } from 'vitest';
import { extractPluginSections, sectionRequires } from '../plugin-sections';
import { parseScript } from '../parser';
import { generateScript } from '../generator';

describe('plugin-sections', () => {
  it('extracts plugin sections verbatim and computes required capabilities', () => {
    const raw = [
      '/* @metadata:begin',
      '{"version":1,"rules":[]}',
      '@metadata:end */',
      '',
      'require ["imap4flags"];',
      '',
      '# BEGIN category-tabs (managed by the Inbox Category Tabs plugin)',
      'if header :contains "from" ["example.com"] { setflag "$cat"; }',
      '# END category-tabs',
      '',
    ].join('\n');
    const parsed = parseScript(raw);
    expect(parsed.isOpaque).toBe(false);
    expect(parsed.rules).toEqual([]);
    expect(parsed.pluginSections).toHaveLength(1);
    expect(parsed.pluginSections?.[0].id).toBe('category-tabs');
    expect(parsed.pluginSections?.[0].requires).toContain('imap4flags');

    const regenerated = generateScript(parsed.rules, undefined, {
      pluginSections: parsed.pluginSections,
      externalRequires: parsed.externalRequires,
    });
    expect(regenerated).toContain('# BEGIN category-tabs (managed by the Inbox Category Tabs plugin)');
    expect(regenerated).toContain('# END category-tabs');
    expect(regenerated).toContain('"imap4flags"');
  });

  it('ignores BEGIN/END markers inside quoted strings', () => {
    const script = [
      'if header :is "subject" "# BEGIN fake (managed by x)',
      'discard;',
      '# END fake" { keep; }',
    ].join('\n');
    expect(extractPluginSections(script).sections).toEqual([]);
    expect(sectionRequires('if fileinto "Archive" { keep; }')).toEqual(['fileinto']);
  });
});
