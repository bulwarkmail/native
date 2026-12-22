import { describe, expect, it } from 'vitest';
import { buildPrintDocument, isPrintingAllowed, printableBody, registerPrintableBody } from '../print-message';
import { buildBodyDocument } from '../email-body-document';
import type { OrgPolicy } from '../org-policy';

const LABELS = { from: 'From', to: 'To', cc: 'Cc', date: 'Date', noSubject: '(No Subject)' };
const EMAIL = {
  subject: 'Plan <b>$& now</b>',
  from: [{ name: 'Ada "A"', email: 'ada@example.org' }],
  to: [{ email: 'bob@example.org' }],
  cc: null,
} as unknown as Parameters<typeof buildPrintDocument>[1];

const body = (rawHtml: string | null, text = '') => buildBodyDocument({
  key: '', rawHtml, text, emptyLabel: '-', blockRemoteImages: true, cidMap: {}, isDark: false,
  messageSpacing: 'auto', plainTextFont: 'sans', quoteLabels: null,
}).html;

describe('printing a message (#248)', () => {
  it('puts the escaped heading first and leaves out empty rows', () => {
    const html = buildPrintDocument(body('<p>Hello</p>'), EMAIL, '22 Dec 2026', LABELS);
    expect(html).toContain('Plan &lt;b&gt;$&amp; now&lt;/b&gt;');
    expect(html).toContain('&lt;ada@example.org&gt;');
    expect(html).not.toContain('Cc:');
    expect(html.indexOf('22 Dec 2026')).toBeLessThan(html.indexOf('<p>Hello</p>'));
    expect(html.indexOf('<body')).toBeLessThan(html.indexOf('22 Dec 2026'));
  });

  it('prints on white, runs no script and fetches no blocked image', () => {
    const html = buildPrintDocument(
      body('<script>alert(1)</script><img src="https://tracker.example/p.gif"><p onclick="x()">Hi</p>'), EMAIL, '', LABELS,
    );
    expect(html).toContain("script-src 'none'");
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/\s(src|srcset|background)="[^"]*tracker\.example/);
    expect(html).toMatch(/img-src data: cid:;/);
    expect(html).toContain('color-scheme: light');
  });

  it('prints the quoted text of a plain message unfolded', () => {
    expect(body(null, 'Yes\n\nOn Monday Bob wrote:\n> one\n> two\n> three\n> four')).not.toContain('<details');
  });

  it('takes the body the reader shows, until it is gone', () => {
    const off = registerPrintableBody('e1', 'acc', () => 'first');
    const offAgain = registerPrintableBody('e1', 'acc', () => 'second');
    off();
    expect(printableBody('e1', 'acc')).toBe('second');
    expect(printableBody('e1', undefined)).toBeNull();
    offAgain();
    expect(printableBody('e1', 'acc')).toBeNull();
  });

  it('is off where the organisation says so', () => {
    expect(isPrintingAllowed(null)).toBe(true);
    expect(isPrintingAllowed({ organisation: { devices: { noPrint: true } } } as unknown as OrgPolicy)).toBe(false);
  });
});
