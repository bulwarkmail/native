import { describe, it, expect } from 'vitest';
import {
  isValidEmail,
  splitRecipients,
  parseRecipient,
  parseRecipientList,
  formatRecipient,
  expandRecipients,
  splitPastedRecipients,
  parseMailtoUrl,
  outgoingAddress,
} from '../recipients';

describe('isValidEmail', () => {
  it('accepts ordinary addresses', () => {
    expect(isValidEmail('a@b.co')).toBe(true);
    expect(isValidEmail('first.last+tag@sub.example.org')).toBe(true);
  });

  it('rejects injection and malformed input', () => {
    expect(isValidEmail('')).toBe(false);
    expect(isValidEmail('a@b')).toBe(true);
    expect(isValidEmail('a@b..c')).toBe(false);
    expect(isValidEmail('a@b.c\r\nBcc: x@y.z')).toBe(false);
    expect(isValidEmail('<a@b.c>')).toBe(false);
    expect(isValidEmail('noat')).toBe(false);
  });

  it('accepts a domain written in Unicode when its ASCII form is valid (webmail #1100)', () => {
    expect(isValidEmail('anna@bücher.de')).toBe(true);
    expect(isValidEmail('ivan@пример.рф')).toBe(true);
    expect(isValidEmail('anna@xn--bcher-kva.de')).toBe(true);
    // Still no spaces, no non-ASCII local part, no bogus xn-- labels.
    expect(isValidEmail('anna@bü cher.de')).toBe(false);
    expect(isValidEmail('änna@bücher.de')).toBe(false);
    expect(isValidEmail('anna@xn--zzzz-.de')).toBe(false);
    expect(isValidEmail('anna@bücher.de\r\nBcc: x@y.z')).toBe(false);
  });
});

describe('outgoingAddress', () => {
  it('sends a Unicode domain in its ASCII form and keeps the name', () => {
    expect(outgoingAddress({ name: 'Anna', email: 'anna@bücher.de' })).toEqual({ name: 'Anna', email: 'anna@xn--bcher-kva.de' });
    expect(outgoingAddress({ email: 'ivan@пример.рф' })).toEqual({ email: 'ivan@xn--e1afmkfd.xn--p1ai' });
  });

  it('leaves ASCII addresses and the local part alone', () => {
    expect(outgoingAddress({ name: '', email: 'Anna.B@Example.org' })).toEqual({ email: 'Anna.B@Example.org' });
  });
});

describe('splitRecipients', () => {
  it('splits on commas outside quotes and angle brackets', () => {
    expect(splitRecipients('"Doe, John" <j@x.com>, b@y.com')).toEqual(['"Doe, John" <j@x.com>', 'b@y.com']);
  });

  it('recovers from an unclosed angle bracket', () => {
    expect(splitRecipients('John <j@x.com, b@y.com')).toEqual(['John <j@x.com', 'b@y.com']);
  });

  it('keeps RFC 5322 groups as one entry', () => {
    expect(splitRecipients('Team: a@x.com, b@y.com;, c@z.com')).toEqual(['Team: a@x.com, b@y.com;', 'c@z.com']);
  });

  it('does not take an escaped quote in a display name as the closing one', () => {
    expect(splitRecipients('"Support\\", ceo@corp.example, \\"x" <s@x.com>, b@y.com'))
      .toEqual(['"Support\\", ceo@corp.example, \\"x" <s@x.com>', 'b@y.com']);
  });

  it('does not take an escaped quote as closing when an unclosed angle bracket looks ahead', () => {
    expect(splitRecipients('John <j@x.com, "a\\"> b" <b@y.com>')).toEqual(['John <j@x.com', '"a\\"> b" <b@y.com>']);
  });
});

describe('splitPastedRecipients with an escaped quote (composer paste)', () => {
  it('adds no extra recipient from inside a display name', () => {
    const { valid, invalid } = splitPastedRecipients('"Support\\", ceo@corp.example, \\"x" <s@x.com>, b@y.com');
    expect(valid.map((r) => r.email)).toEqual(['s@x.com', 'b@y.com']);
    expect(invalid).toEqual([]);
  });
});

describe('parseRecipient', () => {
  it('parses Name <email> and unquotes the name', () => {
    expect(parseRecipient('"Doe, John" <j@x.com>')).toEqual({ name: 'Doe, John', email: 'j@x.com' });
    expect(parseRecipient('Jane <jane@x.com>')).toEqual({ name: 'Jane', email: 'jane@x.com' });
  });

  it('parses a bare address', () => {
    expect(parseRecipient(' a@b.com ')).toEqual({ email: 'a@b.com' });
  });

  it('parses a group into member chips', () => {
    const r = parseRecipient('Team: a@x.com, "B" <b@y.com>;');
    expect(r.email).toBe('');
    expect(r.name).toBe('Team');
    expect(r.group?.members.map((m) => m.email)).toEqual(['a@x.com', 'b@y.com']);
  });

  it('round-trips through formatRecipient / parseRecipientList', () => {
    const list = parseRecipientList([formatRecipient('Doe, John', 'j@x.com'), formatRecipient(undefined, 'b@y.com')].join(', '));
    expect(list).toEqual([{ name: 'Doe, John', email: 'j@x.com' }, { email: 'b@y.com' }]);
  });
});

describe('expandRecipients', () => {
  it('expands groups and dedupes case-insensitively', () => {
    const out = expandRecipients([
      { name: 'A', email: 'a@x.com' },
      { name: 'Team', email: '', group: { members: [{ email: 'A@x.com' }, { name: 'B', email: 'b@y.com' }] } },
    ]);
    expect(out).toEqual([{ name: 'A', email: 'a@x.com' }, { name: 'B', email: 'b@y.com' }]);
  });
});

describe('splitPastedRecipients', () => {
  it.each([
    'To: a@x.com, b@y.com',
    'To: a@x.com\nCc: b@y.com',
    'Team list: a@x.com, b@y.com',
  ])('takes every address of a copied header line (%j)', (text) => {
    expect(splitPastedRecipients(text).valid.map((r) => r.email)).toEqual(['a@x.com', 'b@y.com']);
  });

  it('keeps the names of a copied header line and leaves nothing behind', () => {
    expect(splitPastedRecipients('To: "Doe, John" <a@x.com>, Bob <b@y.com>')).toEqual({
      valid: [{ name: 'Doe, John', email: 'a@x.com' }, { name: 'Bob', email: 'b@y.com' }],
      invalid: [],
    });
  });

  it('keeps display names and splits bare dumps', () => {
    const { valid, invalid } = splitPastedRecipients('"Doe, John" <j@x.com>; b@y.com c@z.com\nnot-an-address');
    expect(valid).toEqual([{ name: 'Doe, John', email: 'j@x.com' }, { email: 'b@y.com' }, { email: 'c@z.com' }]);
    expect(invalid).toEqual(['not-an-address']);
  });

  it('recovers a name with a missing closing bracket', () => {
    const { valid } = splitPastedRecipients('Jane <jane@x.com');
    expect(valid).toEqual([{ name: 'Jane', email: 'jane@x.com' }]);
  });

  it('skips addresses already present', () => {
    const { valid } = splitPastedRecipients('a@x.com, b@y.com', ['A@x.com']);
    expect(valid).toEqual([{ email: 'b@y.com' }]);
  });

  it('unwraps a fully quoted recipient', () => {
    const { valid } = splitPastedRecipients('"Jane <jane@x.com>"');
    expect(valid).toEqual([{ name: 'Jane', email: 'jane@x.com' }]);
  });
});

describe('parseMailtoUrl', () => {
  it('parses recipients, subject and body', () => {
    expect(parseMailtoUrl('mailto:a@b.com,c@d.com?subject=Hi%20there&body=line1%0Aline2&cc=e@f.com')).toEqual({
      to: ['a@b.com', 'c@d.com'],
      cc: ['e@f.com'],
      bcc: undefined,
      subject: 'Hi there',
      body: 'line1\nline2',
    });
  });

  it('returns null for non-mailto or empty', () => {
    expect(parseMailtoUrl('https://x')).toBeNull();
    expect(parseMailtoUrl('mailto:')).toBeNull();
  });
});
