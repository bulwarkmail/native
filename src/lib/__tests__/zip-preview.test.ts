import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { openZip, isZipArchive, ZipEncryptedError, MAX_ZIP_ENTRIES } from '../zip-preview';
import { ZipEntryDamagedError, ZipEntryTooLargeError } from '../zip-entry';

async function makeZip(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [path, text] of Object.entries(files)) zip.file(path, text);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/** The archive with every entry's unpacked size stated as `size`. */
function stateSize(bytes: Uint8Array, size: number): Uint8Array {
  const out = bytes.slice();
  const view = new DataView(out.buffer);
  for (let i = 0; i + 4 <= out.length; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50) view.setUint32(i + 22, size, true);
    if (sig === 0x02014b50) view.setUint32(i + 24, size, true);
  }
  return out;
}

// Set the "encrypted" bit in every local and central header, as a
// password-protected archive has it.
function markEncrypted(bytes: Uint8Array): Uint8Array {
  const out = bytes.slice();
  const view = new DataView(out.buffer);
  for (let i = 0; i + 4 <= out.length; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50) view.setUint16(i + 6, view.getUint16(i + 6, true) | 1, true);
    if (sig === 0x02014b50) view.setUint16(i + 8, view.getUint16(i + 8, true) | 1, true);
  }
  return out;
}

describe('openZip', () => {
  it('lists the files by folder and name, without folders or OS metadata', async () => {
    const archive = await openZip(await makeZip({
      'b.txt': 'b',
      'docs/z.md': '# z',
      'a.txt': 'a',
      'docs/inner/c.csv': '1,2',
      '__MACOSX/docs/._z.md': 'junk',
      '.DS_Store': 'junk',
      'docs/Thumbs.db': 'junk',
    }));
    expect(archive.entries.map((e) => e.path)).toEqual(['a.txt', 'b.txt', 'docs/z.md', 'docs/inner/c.csv']);
    expect(archive.entries[2]).toMatchObject({ name: 'z.md', folder: 'docs', size: 3 });
    expect(archive.truncated).toBe(false);
  });

  it('unpacks an entry of the loaded archive, up to the limit itself', async () => {
    const archive = await openZip(await makeZip({ 'docs/notes.txt': 'Grüße' }));
    const chunks: Uint8Array[] = [];
    await archive.unpack('docs/notes.txt', 7, (chunk) => { chunks.push(chunk); });
    expect(Buffer.concat(chunks).toString('utf8')).toBe('Grüße');
    await expect(archive.unpack('missing.txt', 7, () => undefined)).rejects.toThrow(/not in the archive/);
  });

  it.each([['its true size', null], ['a size of 10 bytes', 10]])('stops unpacking at the limit when the archive states %s', async (_what, stated) => {
    const limit = 256 * 1024;
    const zip = await makeZip({ 'a.txt': 'a'.repeat(4 * 1024 * 1024) });
    const archive = await openZip(stated === null ? zip : stateSize(zip, stated));
    expect(archive.entries[0].size).toBe(stated ?? 4 * 1024 * 1024);
    let unpacked = 0;
    await expect(archive.unpack('a.txt', limit, (chunk) => { unpacked += chunk.byteLength; }))
      .rejects.toBeInstanceOf(ZipEntryTooLargeError);
    expect(unpacked).toBeLessThanOrEqual(limit);
  });

  it('takes an entry within the limit for damaged when its size is not the stated one', async () => {
    const archive = await openZip(stateSize(await makeZip({ 'a.txt': 'a'.repeat(100) }), 10));
    await expect(archive.unpack('a.txt', 1000, () => undefined)).rejects.toBeInstanceOf(ZipEntryDamagedError);
  });

  it('shows names without control characters and still finds the file', async () => {
    const archive = await openZip(await makeZip({ 'do\u0007cs/no\u0000te\u202e.txt': 'x' }));
    expect(archive.entries[0]).toMatchObject({ name: 'note.txt', folder: 'docs' });
    let text = '';
    await archive.unpack(archive.entries[0].path, 10, (chunk) => { text += Buffer.from(chunk).toString(); });
    expect(text).toBe('x');
  });

  it('stops listing at the cap', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < MAX_ZIP_ENTRIES + 5; i++) files[`f${i}.txt`] = '';
    const archive = await openZip(await makeZip(files));
    expect(archive.entries).toHaveLength(MAX_ZIP_ENTRIES);
    expect(archive.truncated).toBe(true);
  });

  it('says when an archive is password-protected', async () => {
    const locked = markEncrypted(await makeZip({ 'secret.txt': 'x' }));
    await expect(openZip(locked)).rejects.toBeInstanceOf(ZipEncryptedError);
  });

  it('rejects data that is not a ZIP', async () => {
    await expect(openZip(new TextEncoder().encode('not a zip'))).rejects.not.toBeInstanceOf(ZipEncryptedError);
  });
});

describe('isZipArchive', () => {
  it('takes ZIPs by type or name, not the formats built on ZIP', () => {
    expect(isZipArchive('a.zip', 'application/zip')).toBe(true);
    expect(isZipArchive('bundle', 'application/x-zip-compressed')).toBe(true);
    expect(isZipArchive('Archive.ZIP', 'application/octet-stream')).toBe(true);
    expect(isZipArchive('contract.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe(false);
    expect(isZipArchive('app.apk', 'application/vnd.android.package-archive')).toBe(false);
  });
});
