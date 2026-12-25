// Decrypts what the composer can't open as it is: a draft saved encrypted
// (crypto/sealed-draft), or an encrypted message that came back from Sent
// when its send was undone or cancelled.

import type { Attachment } from '../api/types';
import type { ComposeDraftContext } from '../navigation/types';
import { openSealedDraft, sealedText, SealedKeyLockedError, SealedNoKeyError } from './crypto/sealed-draft';
import { openSecureMessage, type SecureKeyAccess } from './crypto/secure-message';

export interface OpenDraftDeps {
  keys: SecureKeyAccess;
  /** Read from the account the draft lives in. */
  fetchBlob: (blobId: string, name: string, type: string) => Promise<Uint8Array>;
  /** Upload to the login's own account. */
  upload: (bytes: Uint8Array, type: string) => Promise<{ blobId: string; size: number }>;
}

interface DraftFile {
  name: string;
  type?: string;
  cid?: string;
  disposition?: string;
  bytes: Uint8Array;
}

async function uploadFiles(files: DraftFile[], deps: OpenDraftDeps): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const file of files) {
    const type = file.type || 'application/octet-stream';
    const { blobId, size } = await deps.upload(file.bytes, type);
    out.push({
      blobId, size, name: file.name, type, ...(file.cid ? { cid: file.cid } : {}), ...(file.disposition ? { disposition: file.disposition } : {}),
    } as Attachment);
  }
  return out;
}

/**
 * The draft as the composer takes it. Rejects with SealedKeyLockedError when
 * a key has to be unlocked first and SealedNoKeyError when none on this
 * device fits; the draft on the server stays as it is.
 */
export async function openEncryptedDraft(draft: ComposeDraftContext, deps: OpenDraftDeps): Promise<ComposeDraftContext> {
  const { encrypted, ...rest } = draft;
  if (!encrypted) return draft;
  if (encrypted.kind === 'draft') {
    const sealed = sealedText(draft.textBody);
    if (!sealed) throw new Error('Not a saved draft');
    const { text, html, files } = await openSealedDraft(sealed, deps.keys, async (name) => {
      const part = draft.attachments?.find((a) => a.name === name && !!a.blobId);
      if (!part?.blobId) throw new Error('A file of the draft is missing');
      return deps.fetchBlob(part.blobId, name, part.type);
    });
    return {
      ...rest,
      htmlBody: html || undefined,
      textBody: text || undefined,
      attachments: await uploadFiles(files, deps),
      secured: { mode: sealed.mode, encrypt: true, sign: false },
    };
  }

  if (!encrypted.blobId) throw new Error('The message is missing');
  const raw = await deps.fetchBlob(encrypted.blobId, 'message.eml', 'message/rfc822');
  const result = await openSecureMessage(raw, draft.from?.[0]?.email, deps.keys, undefined, undefined, true);
  if (result?.status.lockedKeyIds) throw new SealedKeyLockedError(result.status.lockedKeyIds);
  if (result?.status.noKey) throw new SealedNoKeyError(encrypted.mode);
  if (!result?.body) throw new Error(result?.status.error ?? 'The message could not be decrypted');
  return {
    ...rest,
    htmlBody: result.body.html || undefined,
    textBody: result.body.text || undefined,
    attachments: await uploadFiles(result.attachments, deps),
    secured: { mode: encrypted.mode, encrypt: result.status.encrypted, sign: result.status.signature !== 'none' },
  };
}
