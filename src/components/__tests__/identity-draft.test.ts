import { describe, it, expect } from 'vitest';
import { changedIdentityFields, identityDraftChanged } from '../settings/identity-draft';

const opened = { name: 'Ada', email: 'ada@example.com', replyTo: '', bcc: '', textSignature: '', htmlSignature: '' };

describe('identity editor', () => {
  it('asks before closing only when something changed (webmail 9d3ae2203)', () => {
    expect(identityDraftChanged(opened, { ...opened })).toBe(false);
    expect(identityDraftChanged(opened, { ...opened, textSignature: '-- \nAda' })).toBe(true);
    expect(identityDraftChanged(opened, { ...opened, bcc: 'archive@example.com' })).toBe(true);
    expect(identityDraftChanged(null, opened)).toBe(false);
  });

  it('saves only what was changed in the editor', () => {
    const signed = { ...opened, textSignature: 'Ada', htmlSignature: '<p>Ada</p>' };
    expect(changedIdentityFields(signed, { ...signed, name: 'Ada L.' })).toEqual(['name']);
    expect(changedIdentityFields(signed, { ...signed, htmlSignature: '<p><b>Ada</b></p>' })).toEqual(['textSignature', 'htmlSignature']);
    expect(changedIdentityFields(signed, { ...signed, textSignature: 'Ada L.' })).toEqual(['textSignature']);
    expect(changedIdentityFields(signed, { ...signed })).toEqual([]);
  });
});
