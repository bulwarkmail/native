import { describe, it, expect } from 'vitest';
import {
  emailExportFilename,
  attachmentDownloadFilename,
  buildSampleEmail,
  DEFAULT_EMAIL_TEMPLATE,
} from '../download-filename';

const SAMPLE = buildSampleEmail();

describe('emailExportFilename', () => {
  it('renders the default template and appends .eml', () => {
    const name = emailExportFilename(SAMPLE, DEFAULT_EMAIL_TEMPLATE);
    expect(name.endsWith('.eml')).toBe(true);
    expect(name).toContain('2026-05-22');
    expect(name).toContain('Alice');
    expect(name).toContain('Bob');
  });

  it('falls back to "email.eml" when the template renders empty', () => {
    expect(emailExportFilename(SAMPLE, '')).toBe('email.eml');
  });

  it('applies the lowercase + underscore transforms', () => {
    const name = emailExportFilename(SAMPLE, {
      template: '{from} {subject}',
      lowercase: true,
      spaceReplacement: 'underscore',
    });
    expect(name).toBe(name.toLowerCase());
    expect(name).not.toContain(' ');
  });

  it('strips diacritics when requested', () => {
    const name = emailExportFilename(SAMPLE, {
      template: '{subject}',
      stripDiacritics: true,
    });
    // "Gerät" → "Gerat"
    expect(name).toContain('Gerat');
    expect(name).not.toContain('ä');
  });
});

describe('attachmentDownloadFilename', () => {
  it('keeps separators and control characters out of an extension the template leaves out', () => {
    expect(attachmentDownloadFilename(SAMPLE, { name: 'a./b\u0000c' }, '{name}')).toBe('a.b_c');
    expect(attachmentDownloadFilename(SAMPLE, { name: '..' })).toBe('attachment');
  });

  const attachment = { name: 'Rechnung 2026.pdf', type: 'application/pdf' };

  it('keeps the original name with the {filename} template', () => {
    const name = attachmentDownloadFilename(SAMPLE, attachment, '{filename}');
    expect(name).toBe('Rechnung 2026.pdf');
  });

  it('keeps names with combining marks, and composes decomposed accents', () => {
    for (const name of ['हिन्दी.pdf', 'ภาษาไทย ที่นี่.pdf']) {
      expect(attachmentDownloadFilename(SAMPLE, { name })).toBe(name);
      expect(attachmentDownloadFilename(null, { name })).toBe(name);
    }
    expect(attachmentDownloadFilename(SAMPLE, { name: 'Re\u0301sume\u0301.pdf' })).toBe('R\u00e9sum\u00e9.pdf');
    expect(attachmentDownloadFilename(SAMPLE, { name: 'I \u2764\uFE0F you.pdf' })).toBe('I _ you.pdf');
  });

  it('re-appends the extension when the template omits it', () => {
    const name = attachmentDownloadFilename(SAMPLE, attachment, '{date_short} {name}');
    expect(name.endsWith('.pdf')).toBe(true);
    expect(name).toContain('2026-05-22');
  });

  it('keeps the extension of a name that has to be shortened', () => {
    const long = { name: `${'Quarterly report '.repeat(15)}final.docx` };
    for (const email of [SAMPLE, null]) {
      const name = attachmentDownloadFilename(email, long);
      expect(name.length).toBeLessThanOrEqual(200);
      expect(name).toMatch(/^Quarterly report .*\.docx$/);
    }
  });

  it('keeps names in any script within the 255 bytes a file system takes', () => {
    const bytes = (name: string) => new TextEncoder().encode(name).length;
    for (const email of [SAMPLE, null]) {
      const name = attachmentDownloadFilename(email, { name: `${'报告'.repeat(90)}.docx` });
      expect(bytes(name)).toBeLessThanOrEqual(255);
      expect(name).toMatch(/^报告.*\.docx$/);
    }
    const mail = {
      ...SAMPLE,
      from: [{ name: 'Александр Константинопольский', email: 'a@example.com' }],
      to: [{ name: 'Екатерина Владимировна', email: 'e@example.com' }],
      subject: 'Приглашение на ежегодное собрание '.repeat(3),
    };
    const eml = emailExportFilename(mail);
    expect(bytes(eml)).toBeLessThanOrEqual(255);
    expect(eml).toMatch(/Приглашение.*\.eml$/);
  });

  it('falls back to the raw name when no email is provided', () => {
    const name = attachmentDownloadFilename(null, attachment);
    expect(name).toBe('Rechnung 2026.pdf');
  });
});
