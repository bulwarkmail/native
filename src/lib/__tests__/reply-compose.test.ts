import { describe, it, expect } from 'vitest';
import type { Email, Identity } from '../../api/types';
import { rewriteCidImagesForEditor, rewriteInlineImages } from '../compose-html';
import { replyComposeParams } from '../reply-compose';
import { resolveReplyIdentity } from '../reply-identity';

const source = {
  id: 'm1',
  threadId: 't1',
  mailboxIds: {},
  keywords: {},
  size: 1,
  receivedAt: '2026-10-14T10:00:00Z',
  subject: 'Hello',
  from: [{ name: 'Petra', email: 'petra@example.net' }],
  textBody: [{ partId: '1', type: 'text/plain' }],
  bodyValues: { 1: { value: 'Please confirm.' } },
} as unknown as Email;

describe('replyComposeParams', () => {
  it('carries the text typed in quick reply into the composer', () => {
    const params = replyComposeParams('reply', source, undefined, 'Got it, thanks!');
    expect(params?.prefillBody).toBe('Got it, thanks!');
    expect(params?.replyTo?.from.email).toBe('petra@example.net');
  });

  it('adds nothing when nothing was typed', () => {
    expect(replyComposeParams('reply', source)?.prefillBody).toBeUndefined();
    expect(replyComposeParams('reply', source, undefined, '   ')?.prefillBody).toBeUndefined();
  });

  it('lets the reply From match an address the message names only in Bcc (native #87)', () => {
    const viaBcc = {
      ...source,
      to: [{ name: 'owner/repo', email: 'repo@noreply.github.com' }],
      bcc: [{ email: 'github@example.com' }],
    } as Email;
    const params = replyComposeParams('reply', viaBcc);
    expect(params?.replyTo?.bcc).toEqual([{ email: 'github@example.com' }]);
    const identities = [
      { id: 'main', name: 'Me', email: 'me@example.com', mayDelete: false },
    ] as Identity[];
    const resolved = resolveReplyIdentity(identities, params!.replyTo!, {
      ownEmails: ['me@example.com'], catchAll: true, matchMode: 'domain',
    });
    expect(resolved?.identityId).toBe('main');
    expect(resolved?.overrideEmail).toBe('github@example.com');
  });

  // Webmail #1353: the alias shows up only in Delivered-To.
  it('replies from the address the mail was delivered to', () => {
    const delivered = {
      ...source,
      to: [{ name: 'owner/repo', email: 'repo@noreply.github.com' }],
      headers: [{ name: 'Delivered-To', value: 'info@example.com' }],
    } as unknown as Email;
    const params = replyComposeParams('reply', delivered);
    expect(params?.replyTo?.deliveredTo).toEqual(['info@example.com']);
    const identities = [
      { id: 'main', name: 'Me', email: 'me@example.com', mayDelete: false },
      { id: 'info', name: 'Info', email: 'info@example.com', mayDelete: true },
    ] as Identity[];
    expect(resolveReplyIdentity(identities, params!.replyTo!, { ownEmails: ['me@example.com'], catchAll: false }))
      .toEqual({ identityId: 'info' });
  });
});

describe('replyComposeParams: quoted inline images', () => {
  const quotedImage = { blobId: 'b-img', type: 'image/png', name: 'logo.png', disposition: 'inline', cid: '<logo@x>' };
  const unusedInline = { blobId: 'b-sig', type: 'image/png', name: 'sig.png', disposition: 'inline', cid: 'sig@x' };
  const file = { blobId: 'b-pdf', type: 'application/pdf', name: 'report.pdf', disposition: 'attachment' };
  const withImage = {
    ...source,
    htmlBody: [{ partId: '2', type: 'text/html' }],
    textBody: [{ partId: '1', type: 'text/plain' }],
    bodyValues: { 1: { value: 'Hi' }, 2: { value: '<p>Hi <img src="cid:logo@x"></p>' } },
    attachments: [quotedImage, unusedInline, file],
  } as unknown as Email;

  it('keeps the matched MIME id through quoting, editing and sending', () => {
    const html = '<img src="cid:logo%40x">';
    const encoded = { ...withImage, bodyValues: { 2: { value: html } } };
    expect(replyComposeParams('reply', encoded)?.replyTo?.attachments).toEqual([quotedImage]);
    expect(replyComposeParams('forward', encoded)?.replyTo?.attachments).toEqual([quotedImage, file]);
    const editor = rewriteCidImagesForEditor(html, new Set(['logo@x']));
    expect(editor.cids).toEqual(['logo@x']);
    expect(rewriteInlineImages(editor.html)).toEqual({ html: '<img src="cid:logo@x">', usedCids: ['logo@x'] });
    expect(rewriteCidImagesForEditor('<img src="CID:logo%40x">', new Set(['logo@x'])).cids).toEqual(['logo@x']);
    const literal = { ...quotedImage, cid: 'logo%40x', blobId: 'literal' };
    const both = { ...encoded, attachments: [quotedImage, literal] };
    expect(replyComposeParams('reply', both)?.replyTo?.attachments).toEqual([literal]);
    expect(rewriteCidImagesForEditor(html, new Set(['logo@x', literal.cid])).cids).toEqual([literal.cid]);
  });

  it('hands a reply the image its quote embeds and nothing else', () => {
    expect(replyComposeParams('reply', withImage)?.replyTo?.attachments).toEqual([quotedImage]);
    expect(replyComposeParams('reply', source)?.replyTo?.attachments).toBeUndefined();
  });

  it('hands a forward the quoted image and the files, not unused inline images', () => {
    expect(replyComposeParams('forward', withImage)?.replyTo?.attachments).toEqual([quotedImage, file]);
  });

  it('hands a forward a file marked inline with a Content-ID', () => {
    const placed = { blobId: 'b-doc', type: 'application/pdf', name: 'offer.pdf', disposition: 'inline', cid: 'offer@x' };
    const mail = { ...withImage, attachments: [unusedInline, placed] } as unknown as Email;
    expect(replyComposeParams('forward', mail)?.replyTo?.attachments).toEqual([placed]);
  });
});

describe('replyComposeParams: report parts', () => {
  const file = { blobId: 'b-pdf', type: 'application/pdf', name: 'report.pdf', disposition: 'attachment' };
  const reports = [
    { blobId: 'r1', type: 'message/delivery-status', name: null, disposition: 'attachment' },
    { blobId: 'r2', type: 'message/disposition-notification', name: null, disposition: 'attachment' },
    { blobId: 'r3', type: 'message/global-delivery-status', name: null, disposition: 'attachment' },
    { blobId: 'r4', type: 'Message/Global-Disposition-Notification; charset=utf-8', name: null, disposition: 'attachment' },
  ];
  const bounce = { ...source, attachments: [...reports, file] } as unknown as Email;

  it('leaves bounce and receipt reports, the global forms too, out of a forward', () => {
    expect(replyComposeParams('forward', bounce)?.replyTo?.attachments).toEqual([file]);
  });
});
