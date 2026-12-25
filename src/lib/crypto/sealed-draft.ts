// A draft of a message marked for encryption, as the server keeps it: the
// text, the HTML and the list of files as JSON, encrypted to the user's own
// key and written into the text body under a note, and each file encrypted
// on its own in a part with a random name. Subject and recipients stay
// readable, since the server lists drafts by them.
//
// With S/MIME that is the format of the webmail's plugin (repos/plugins/
// smime/src/drafts.js), so either app opens the other's drafts. PGP drafts
// have the same shape around a PGP MESSAGE.

import type { OutgoingAttachment, OutgoingEmail } from '../../api/email';
import type { Attachment } from '../../api/types';
import type { CryptoKeyRecord } from '../../stores/crypto-keys-store';
import { generateUUID } from '../uuid';
import { base64Decode, base64Encode, toCrlf } from './mime';
import { decryptForSelf, encryptForSelf, encryptionKeyIds, keyHasId, PGP_DRAFT_COMMENT } from './pgp';
import type { SecureKeyAccess } from './secure-message';
import type { SecureMode } from './secure-send';

const FORMAT: Record<SecureMode, string> = { smime: 'bulwark-smime-draft', pgp: 'bulwark-pgp-draft' };
const PART: Record<SecureMode, { type: string; extension: string }> = {
  smime: { type: 'application/pkcs7-mime', extension: 'p7m' },
  pgp: { type: 'application/octet-stream', extension: 'pgp' },
};
const CMS_ARMOR = /-----BEGIN CMS-----[\r\nA-Za-z0-9+/=]+-----END CMS-----\s*$/;
const PGP_ARMOR = new RegExp(`-----BEGIN PGP MESSAGE-----\\r?\\n(?:[^\\r\\n]+\\r?\\n)*Comment: ${PGP_DRAFT_COMMENT}\\r?\\n[^-]+-----END PGP MESSAGE-----\\s*$`);
/** An upload no message uses stays for an hour on Stalwart; a file is uploaded again after half of it. */
const UPLOAD_FRESH_MS = 30 * 60_000;

export interface SealedText {
  mode: SecureMode;
  armor: string;
}

export interface DraftFile {
  /** The name of the part it is in. */
  part: string;
  name: string;
  type?: string;
  size?: number;
  cid?: string;
  disposition?: 'attachment' | 'inline';
}

export interface DraftContent {
  text: string;
  html: string | null;
  attachments: DraftFile[];
}

/** The encrypted draft in a text body, or null for any other text. */
export function sealedText(text: string | null | undefined): SealedText | null {
  const cms = text ? CMS_ARMOR.exec(text) : null;
  if (cms) return { mode: 'smime', armor: cms[0].trimEnd() };
  const pgp = text?.includes(PGP_DRAFT_COMMENT) ? PGP_ARMOR.exec(text) : null;
  return pgp ? { mode: 'pgp', armor: pgp[0].trimEnd() } : null;
}

/** The draft needs a key of ours that is locked. */
export class SealedKeyLockedError extends Error {
  constructor(readonly keyIds: string[]) {
    super('The key is locked');
    this.name = 'SealedKeyLockedError';
  }
}

/** No key on this device opens the draft. */
export class SealedNoKeyError extends Error {
  constructor(readonly mode: SecureMode) {
    super('No key on this device opens the draft');
    this.name = 'SealedNoKeyError';
  }
}

async function sealBytes(bytes: Uint8Array, key: CryptoKeyRecord): Promise<Uint8Array> {
  if (key.kind === 'pgp') return await encryptForSelf(bytes, key.publicKeyArmored, 'binary') as Uint8Array;
  const { smimeAuthEncrypt } = await import('./smime/cms');
  return smimeAuthEncrypt(bytes, base64Decode(key.certificate));
}

/** Decrypt the draft's text body (`armor`) or one of its parts. */
async function openBytes(sealed: Uint8Array | string, mode: SecureMode, keys: SecureKeyAccess): Promise<Uint8Array> {
  if (mode === 'pgp') {
    if (typeof sealed === 'string') {
      const ids = await encryptionKeyIds(sealed);
      const mine: Array<{ id: string; unlocked: boolean }> = [];
      for (const k of keys.pgpOwnKeys()) if (await keyHasId(k.publicKeyArmored, ids)) mine.push(k);
      if (mine.length === 0) throw new SealedNoKeyError(mode);
      if (!mine.some((k) => k.unlocked)) throw new SealedKeyLockedError(mine.map((k) => k.id));
    }
    return decryptForSelf(sealed, keys.pgpDecryptionKeys());
  }
  const cms = await import('./smime/cms');
  const der = typeof sealed === 'string' ? base64Decode(sealed.replace(/-----[^-]+-----/g, '')) : sealed;
  const material = keys.smimeKeys();
  const mine = cms.matchingKeyIds(der, material);
  if (mine.length === 0) throw new SealedNoKeyError(mode);
  if (!material.some((k) => mine.includes(k.id) && k.pkcs8)) throw new SealedKeyLockedError(mine);
  // The user's own drafts carry a tag; without one anybody could have rewritten it.
  if (!cms.isAuthEnvelopedData(der)) throw new Error('The draft was changed');
  return (await cms.smimeDecrypt(der, material)).mimeBytes;
}

function parseContent(bytes: Uint8Array, mode: SecureMode): DraftContent {
  const content = JSON.parse(new TextDecoder().decode(bytes)) as DraftContent & { format?: string };
  const valid = content?.format === FORMAT[mode]
    && typeof content.text === 'string'
    && (content.html === null || typeof content.html === 'string')
    && Array.isArray(content.attachments)
    && content.attachments.every((a) => typeof a?.part === 'string' && typeof a.name === 'string');
  if (!valid) throw new Error('Not a saved draft');
  return { text: content.text, html: content.html, attachments: content.attachments };
}

export interface OpenedDraftFile extends DraftFile {
  bytes: Uint8Array;
}

/** Decrypt a draft; `readPart` gives the bytes of the part with that name. */
export async function openSealedDraft(
  sealed: SealedText,
  keys: SecureKeyAccess,
  readPart: (name: string) => Promise<Uint8Array>,
): Promise<{ text: string; html: string | null; files: OpenedDraftFile[] }> {
  const content = parseContent(await openBytes(sealed.armor, sealed.mode, keys), sealed.mode);
  const files: OpenedDraftFile[] = [];
  for (const file of content.attachments) files.push({ ...file, bytes: await openBytes(await readPart(file.part), sealed.mode, keys) });
  return { text: content.text, html: content.html, files };
}

export interface SealDeps {
  /** `accountId`: the account a part was uploaded to; unset for the composer's own files. */
  fetchBlob: (blobId: string, name: string, type: string, accountId?: string) => Promise<Uint8Array>;
  upload: (bytes: Uint8Array, type: string, accountId?: string) => Promise<{ blobId: string; size: number }>;
}

interface SealedPart {
  name: string;
  blobId: string;
  size: number;
  keyId: string;
  accountId?: string;
  mode: SecureMode;
  /** In the saved draft, which keeps it; else an upload that expires. */
  saved: boolean;
  /** When the readable upload was made or seen last. */
  plainAt: number;
}

/**
 * Encrypts the versions of one draft. A file is encrypted and uploaded once
 * and taken again by the versions after. The composer sends files from their
 * readable uploads, which no draft keeps alive: see `keepUploads`.
 */
export class DraftSealer {
  private parts = new Map<string, SealedPart>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * The draft to save instead of `outgoing`. `replacesPlain`: the version
   * before is a readable one whose parts go with it, so its files are
   * uploaded again. `moved` maps the blobs of files that have a new one.
   */
  async seal(
    outgoing: OutgoingEmail,
    opts: { key: CryptoKeyRecord; accountId?: string; note: string; replacesPlain?: boolean },
    deps: SealDeps,
  ): Promise<{ sealed: OutgoingEmail; moved: Map<string, string> }> {
    const { key } = opts;
    const mode = key.kind;
    const moved = new Map<string, string>();
    const files: DraftFile[] = [];
    const attachments: OutgoingAttachment[] = [];
    for (const a of outgoing.attachments ?? []) {
      let part = this.parts.get(a.blobId);
      if (!part || part.keyId !== key.id || part.accountId !== opts.accountId) {
        const bytes = await deps.fetchBlob(a.blobId, a.name, a.type);
        const { blobId, size } = await deps.upload(await sealBytes(bytes, key), PART[mode].type, opts.accountId);
        part = {
          name: `${generateUUID()}.${PART[mode].extension}`, blobId, size, keyId: key.id, accountId: opts.accountId, mode, saved: false, plainAt: this.now(),
        };
        let plain = a.blobId;
        if (opts.replacesPlain) {
          plain = (await deps.upload(bytes, a.type)).blobId;
          moved.set(a.blobId, plain);
        }
        this.parts.set(plain, part);
      }
      files.push({
        part: part.name, name: a.name, type: a.type, size: a.size,
        ...(a.cid ? { cid: a.cid } : {}),
        ...(a.disposition ? { disposition: a.disposition } : {}),
      });
      attachments.push({ blobId: part.blobId, name: part.name, type: PART[mode].type, size: part.size, disposition: 'attachment' });
    }
    const content = new TextEncoder().encode(JSON.stringify({
      format: FORMAT[mode], text: outgoing.textBody ?? '', html: outgoing.htmlBody ?? null, attachments: files,
    }));
    const armor = key.kind === 'pgp'
      ? toCrlf((await encryptForSelf(content, key.publicKeyArmored, 'armored') as string).trimEnd())
      : `-----BEGIN CMS-----\r\n${base64Encode(await sealBytes(content, key))}\r\n-----END CMS-----`;
    return {
      sealed: {
        ...outgoing,
        textBody: `${opts.note}\r\n\r\n${armor}\r\n`,
        htmlBody: undefined,
        attachments: attachments.length ? attachments : undefined,
      },
      moved,
    };
  }

  /** The sealed draft was saved: its parts are the ones to use from now on. */
  saved(attachments: readonly Pick<Attachment, 'blobId' | 'name'>[]): void {
    const byName = new Map(attachments.map((a) => [a.name, a.blobId]));
    for (const [plain, part] of this.parts) {
      const blobId = byName.get(part.name);
      if (blobId) this.parts.set(plain, { ...part, blobId, saved: true });
      else this.parts.delete(plain);
    }
  }

  /** The save failed: uploads made for it may be why, or be gone by the next try. */
  failed(): void {
    for (const [blobId, part] of this.parts) if (!part.saved) this.parts.delete(blobId);
  }

  /** The draft is saved readable: nothing encrypted is left of it. */
  clear(): void {
    this.parts.clear();
  }

  /**
   * Upload the files of `outgoing` again whose readable upload is about to
   * expire, or has: then from the encrypted part, for which `keys` waits for
   * an unlocked key. Returns the blobs of files that have a new one.
   */
  async keepUploads(outgoing: Pick<OutgoingEmail, 'attachments'>, deps: SealDeps, keys: (mode: SecureMode) => Promise<SecureKeyAccess>): Promise<Map<string, string>> {
    const moved = new Map<string, string>();
    for (const a of outgoing.attachments ?? []) {
      const part = this.parts.get(a.blobId);
      if (!part || this.now() - part.plainAt < UPLOAD_FRESH_MS) continue;
      let bytes: Uint8Array;
      try {
        bytes = await deps.fetchBlob(a.blobId, a.name, a.type);
      } catch {
        const access = await keys(part.mode);
        bytes = await openBytes(await deps.fetchBlob(part.blobId, part.name, PART[part.mode].type, part.accountId), part.mode, access);
      }
      const { blobId } = await deps.upload(bytes, a.type);
      this.parts.delete(a.blobId);
      this.parts.set(blobId, { ...part, plainAt: this.now() });
      moved.set(a.blobId, blobId);
    }
    return moved;
  }
}
