import { describe, expect, it, vi, beforeEach } from 'vitest';
import { signatureQuoteLine, swapPlainTextSignature } from '../signature-utils';
import { DRAFT_SIGNATURE_HEADER, draftSignatureAtEnd, draftSignatureProperty } from '../draft-signature';

const requestMock = vi.fn();
vi.mock('../../api/jmap-client', () => ({
  jmapClient: {
    accountId: 'acc-1',
    session: { capabilities: { 'urn:ietf:params:jmap:mail': {} } },
    request: (...args: unknown[]) => requestMock(...args),
    getMaxObjectsInSet: () => 500,
    getMaxObjectsInGet: () => 500,
    getMaxCallsInRequest: () => 16,
    learnHoldLimit: () => undefined,
  },
}));

import { saveDraftVersion, type OutgoingEmail } from '../../api/email';

describe('draft-signature', () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  it('builds and parses X-Bulwark-Signature from both object maps and header arrays', () => {
    expect(DRAFT_SIGNATURE_HEADER).toBe('X-Bulwark-Signature');
    expect(draftSignatureProperty(undefined)).toEqual({});
    expect(draftSignatureProperty(true)).toEqual({ 'header:X-Bulwark-Signature:asText': 'end' });
    expect(draftSignatureProperty(false)).toEqual({ 'header:X-Bulwark-Signature:asText': 'none' });

    expect(draftSignatureAtEnd({ 'x-bulwark-signature': ' end ' })).toBe(true);
    expect(draftSignatureAtEnd({ 'X-Bulwark-Signature': ['none'] })).toBe(false);
    expect(draftSignatureAtEnd([{ name: 'Subject', value: 'Hi' }, { name: 'X-Bulwark-Signature', value: 'end' }])).toBe(true);
    expect(draftSignatureAtEnd([{ name: 'x-bulwark-signature', value: 'none' }])).toBe(false);
    expect(draftSignatureAtEnd({ 'X-Bulwark-Signature': 'maybe' })).toBeUndefined();
    expect(draftSignatureAtEnd({ 'X-Bulwark-Signature': 'above:0' })).toBeUndefined();
    expect(draftSignatureAtEnd([{ name: 'X-Bulwark-Signature', value: 'above:0' }])).toBeUndefined();
    expect(draftSignatureProperty(0)).toEqual({});
    expect(draftSignatureAtEnd({})).toBeUndefined();
  });

  it('replaces only the signature above the saved quote after a line-ending conversion', () => {
    const sender = { textSignature: 'Jane\nSupport' };
    const quote = 'On Friday, Bob wrote:\n> Hello\n\n-- \nJane\nSupport';
    const body = 'Thanks\n\n-- \nJane\nSupport\n\n' + quote;
    const value = draftSignatureProperty(6)['header:X-Bulwark-Signature:asText'];
    expect(value).toBe('above:6');
    expect(signatureQuoteLine(body, quote.split('\n')[0], sender)).toBe(6);
    expect(signatureQuoteLine(body, quote.split('\n')[0], { textSignature: 'Someone else' })).toBeUndefined();
    const marker = draftSignatureAtEnd([{ name: DRAFT_SIGNATURE_HEADER, value }]);
    expect(draftSignatureAtEnd({ [DRAFT_SIGNATURE_HEADER]: value })).toBe(marker);
    const reopened = body.replace(/\n/g, '\r\n');
    const aboveQuote = reopened.split(/\r?\n/)[Number(marker)];
    expect(swapPlainTextSignature(reopened, sender, { textSignature: 'Team' }, { separator: true, aboveQuote }))
      .toBe('Thanks\n\n-- \nTeam\n\n' + quote);
  });

  it('writes X-Bulwark-Signature when saving a plain-text draft', async () => {
    requestMock.mockResolvedValueOnce({
      methodResponses: [
        ['Email/set', { created: { draft: { id: 'd1' } } }, '0'],
        ['Email/get', { list: [{ id: 'd1', attachments: [] }] }, '1'],
      ],
    });
    const draft: OutgoingEmail = {
      from: [{ email: 'alice@example.org' }],
      to: [{ email: 'bob@example.org' }],
      subject: 'Hello',
      textBody: 'Body',
      signatureAtEnd: false,
    };
    await saveDraftVersion(draft, 'drafts-1');
    const emailCreate = requestMock.mock.calls[0][0][0][1].create.draft;
    expect(emailCreate['header:X-Bulwark-Signature:asText']).toBe('none');
  });
});
