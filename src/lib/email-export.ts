import { Alert, NativeModules, Platform } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import * as IntentLauncher from 'expo-intent-launcher';
import * as Sharing from 'expo-sharing';
import { jmapClient } from '../api/jmap-client';
import { getDownloadUrl, isStaleUploadCopy } from '../api/blob';
import type { Attachment, Email } from '../api/types';
import { useSettingsStore } from '../stores/settings-store';
import { t } from '../stores/locale-store';
import { toast } from '../stores/toast-store';
import {
  attachmentDownloadFilename,
  emailExportFilename,
  type EmailFilenameOptions,
} from './download-filename';
import { getClientCertAlias, secureFetch } from './client-cert';
import { sniffImageMime } from './email-html';
import { safeAttachmentName } from './file-name-rules';
import { stripBidiControls } from './bidi';
import { singleLine } from './single-line';
import { ANDROID_PACKAGE_MIME, handoffMimeType } from './file-preview';
import { isForeignContentUri } from './share-intent';
import { androidDistribution } from './platform-capabilities';
import { assertCanDownload, assertCanExport } from './download-guard';

const RFC822 = 'message/rfc822';
const FLAG_GRANT_READ_URI_PERMISSION = 0x00000001;

// Largest inline image we base64-encode in JS memory. Anything bigger is
// streamed to a cache file and encoded natively so the JS thread doesn't
// freeze on megabytes of string concatenation.
const MAX_IN_MEMORY_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;

// Temp files handed to viewers / the share sheet older than this are swept.
const STALE_EXPORT_MS = 24 * 60 * 60 * 1000;

// Read the user's filename template + transform preferences for exports.
function emailFileOptions(): EmailFilenameOptions {
  const s = useSettingsStore.getState();
  return {
    template: s.emailExportTemplate,
    spaceReplacement: s.exportSpaceReplacement,
    lowercase: s.exportLowercase,
    stripDiacritics: s.exportStripDiacritics,
  };
}

function attachmentFileOptions(): EmailFilenameOptions {
  const s = useSettingsStore.getState();
  return {
    template: s.attachmentExportTemplate,
    spaceReplacement: s.exportSpaceReplacement,
    lowercase: s.exportLowercase,
    stripDiacritics: s.exportStripDiacritics,
  };
}

/** The name "Save" gives an attachment of `email`: the user's attachment filename template. */
export function attachmentSaveName(email: Email, name: string | undefined, type: string | undefined): string {
  return attachmentDownloadFilename(email, { name, type }, attachmentFileOptions());
}

// ─── Temp-file housekeeping ─────────────────────────────────────────────

// Every temp file we hand to another app lives in one sub-directory of the
// cache so the sweep below only ever touches our own files.
function exportsDir(): Directory {
  return new Directory(Paths.cache, 'bulwark-exports');
}

function ensureDir(dir: Directory): void {
  try {
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  } catch { /* best effort - the download will surface a real error */ }
}

function deleteQuietly(file: { readonly exists: boolean; delete(): void }): void {
  try {
    if (file.exists) file.delete();
  } catch { /* already gone or still in use - the sweep gets it later */ }
}

// Every temp file gets a folder of its own with this prefix (see cacheBlobFile).
const TEMP_DIR_PREFIX = 'preview-';
// The folders of files unpacked from an archive (see writePreviewPieces).
const UNPACKED_DIR_PREFIX = `${TEMP_DIR_PREFIX}unpacked-`;

/** How much of the files unpacked earlier stays when another one is unpacked. */
const UNPACKED_KEEP_BYTES = 250 * 1024 * 1024;

/**
 * Drop the oldest unpacked files over UNPACKED_KEEP_BYTES. One handed to
 * another app is not deleted afterwards, as that app may still be reading it;
 * so the latest always stays.
 */
function dropOldUnpackedFiles(): void {
  try {
    const dir = exportsDir();
    if (!dir.exists) return;
    // Their names start with the time they were made.
    const newestFirst = dir.list()
      .filter((e): e is Directory => e instanceof Directory && e.name.startsWith(UNPACKED_DIR_PREFIX))
      .sort((a, b) => (a.name < b.name ? 1 : -1));
    let kept = 0;
    newestFirst.forEach((unpacked, i) => {
      kept += unpacked.size ?? 0;
      if (i > 0 && kept > UNPACKED_KEEP_BYTES) unpacked.delete();
    });
  } catch { /* housekeeping only */ }
}

function deleteStaleFiles(dir: Directory, now: number, maxAgeMs: number): void {
  for (const entry of dir.list()) {
    if (!(entry instanceof File)) continue;
    const modified = (entry as { modificationTime?: number | null }).modificationTime;
    const age = typeof modified === 'number' ? now - modified : Number.POSITIVE_INFINITY;
    if (age > maxAgeMs) deleteQuietly(entry);
  }
}

/**
 * Remove temp files older than a day. Files shared into other apps could not
 * always be deleted right after the share sheet closed (the receiving app may
 * still be reading them), so anything that slipped through is collected here,
 * including the folder each file was in. Also removes the cache copies of
 * shared files that an earlier run was killed while uploading (`api/blob`),
 * and on iOS files left in the documents folder. Runs once per process, lazily
 * before the first export, and is also safe to call at launch.
 */
let sweptThisProcess = false;
export async function sweepStaleExportFiles(maxAgeMs = STALE_EXPORT_MS): Promise<void> {
  if (sweptThisProcess) return;
  sweptThisProcess = true;
  try {
    for (const entry of Paths.cache.list()) {
      if (entry instanceof File && isStaleUploadCopy(entry.name)) deleteQuietly(entry);
    }
  } catch { /* housekeeping only */ }
  if (Platform.OS === 'ios') {
    try {
      // Copies earlier versions kept of saved files. What the app keeps in
      // the documents folder is all in folders of its own (offline mail).
      for (const entry of Paths.document.list()) {
        if (entry instanceof File) deleteQuietly(entry);
      }
    } catch { /* housekeeping only */ }
  }
  try {
    const dir = exportsDir();
    if (!dir.exists) return;
    const now = Date.now();
    deleteStaleFiles(dir, now, maxAgeMs);
    for (const entry of dir.list()) {
      if (!(entry instanceof Directory) || !entry.name.startsWith(TEMP_DIR_PREFIX)) continue;
      try {
        deleteStaleFiles(entry, now, maxAgeMs);
        if (entry.list().length === 0) entry.delete();
      } catch { /* in use - a later launch gets it */ }
    }
  } catch { /* housekeeping only */ }
}

// Delete a temp file once the share sheet has resolved. iOS copies the file
// for the receiving extension, so it can go immediately; Android hands the
// content URI to the target app, which may still be streaming it, so give it
// a grace period and leave the rest to the sweep.
function scheduleTempCleanup(file: File): void {
  if (Platform.OS === 'android') {
    setTimeout(() => discardPreviewFile(file), 60_000);
  } else {
    discardPreviewFile(file);
  }
}

// expo-sharing only accepts `file://` URLs and rejects `content://` with
// "Only local file URLs are supported". On Android it then wraps the file
// itself with its bundled SharingFileProvider before launching the share
// intent, so every `Sharing.shareAsync` below gets `downloaded.uri` and must
// NOT be pre-translated to `downloaded.contentUri`. `openWithViewer` is the
// one exception: it assembles the intent itself, so there it's the reverse —
// only a content URI is grantable to another app.

/** The most of a file's name the question before handing it on shows. */
const NAME_IN_QUESTION_MAX = 60;

/**
 * A file's name as the question shows it: one line, without control or
 * directional formatting characters, and cut in the middle when long, so
 * the extension stays in view.
 */
export function nameInQuestion(name: string): string {
  // eslint-disable-next-line no-control-regex
  const line = singleLine(stripBidiControls(name).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' '));
  if (line.length <= NAME_IN_QUESTION_MAX) return line;
  const dot = line.lastIndexOf('.');
  const ext = dot > 0 && line.length - dot <= 12 ? line.slice(dot) : '';
  return `${line.slice(0, NAME_IN_QUESTION_MAX - ext.length - 1).trimEnd()}…${ext}`;
}

/**
 * Before a file handed to another app goes as an app package (a name ending
 * in .apk, see handoffMimeType): asks in the app's own dialog, which says
 * that it is an app package from a mail. Resolves true to go on. Only the
 * GitHub build on Android asks: the Play build can't install packages, and
 * iOS can't run them.
 */
export function confirmHandoff(name: string | undefined, type: string | null | undefined): Promise<boolean> {
  if (Platform.OS !== 'android' || androidDistribution === 'play') return Promise.resolve(true);
  if (handoffMimeType(name, type) !== ANDROID_PACKAGE_MIME) return Promise.resolve(true);
  return new Promise((resolve) => {
    Alert.alert(
      t('email_viewer.package_handoff.title', 'App package from a mail'),
      t(
        'email_viewer.package_handoff.message',
        '"{name}" is an Android app package. An app installed from a mail can take over this device. Only continue if you expected this file.',
        { name: nameInQuestion(name ?? '') },
      ),
      [
        { text: t('common.cancel', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
        { text: t('email_viewer.package_handoff.continue', 'Continue'), style: 'destructive', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

// Android-only: hand the file to whichever app owns the type (PDF viewer,
// gallery, video player, ...) rather than to the share sheet. Returns false
// when the handoff didn't happen so the caller can fall back to sharing —
// most often because no installed app handles the MIME type, in which case
// startActivityAsync rejects with ActivityNotFoundException.
async function openWithViewer(file: File, mimeType: string): Promise<boolean> {
  try {
    await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
      // Read-only grant, scoped to the receiving app for the life of the
      // intent. Deliberately no FLAG_ACTIVITY_NEW_TASK: expo-intent-launcher
      // uses startActivityForResult, and a new task cancels that result.
      data: file.contentUri,
      type: handoffMimeType(file.name, mimeType),
      flags: FLAG_GRANT_READ_URI_PERMISSION,
    });
    return true;
  } catch (e) {
    console.warn('[attachments] no viewer for', mimeType, '- falling back to share:', e);
    return false;
  }
}

function isUnauthorizedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b401\b|unauthori[sz]ed/i.test(msg);
}

// Routes the download via the client-cert-aware native module when the user
// has picked a cert, and via expo-file-system's native streaming downloader
// otherwise. The streaming path scales to large attachments without buffering
// in JS, so we keep using it as the default.
//
// Both paths bypass the JMAP client's fetch wrapper, so the OAuth token has to
// be refreshed here: proactively before the header is captured, and once
// reactively when the server still answers 401 (a token that expired between
// the check and the request). Called in the same step as `url` was read from
// the session.
async function downloadInto(
  url: string,
  dest: File,
  parent: Directory,
): Promise<File> {
  const { login } = jmapClient;
  await jmapClient.ensureFreshToken();
  const alias = await getClientCertAlias(url);
  ensureDir(parent);
  const attempt = async (): Promise<File> => {
    if (!alias) {
      // The static returns a separately-typed `FileSystemFile`; we already
      // have a fully-typed `File` referencing the same uri, so we ignore the
      // return value and re-use our `dest` reference for downstream code.
      await File.downloadFileAsync(url, dest, {
        headers: { Authorization: jmapClient.authHeaderFor(login) },
        idempotent: true,
      });
      return dest;
    }
    const response = await secureFetch(url, {
      headers: { Authorization: jmapClient.authHeaderFor(login) },
    });
    if (!response.ok) {
      throw new Error(t('files.download_failed_status', 'Download failed (HTTP {status})', { status: response.status }));
    }
    if (dest.exists) dest.delete();
    const buffer = await response.arrayBuffer();
    dest.create();
    dest.write(new Uint8Array(buffer));
    return dest;
  };
  try {
    return await attempt();
  } catch (err) {
    if (isUnauthorizedError(err) && (await jmapClient.forceRefreshToken(login))) {
      return attempt();
    }
    throw err;
  }
}

let tempSeq = 0;

function newTempDir(prefix = TEMP_DIR_PREFIX): Directory {
  tempSeq += 1;
  return new Directory(exportsDir(), `${prefix}${Date.now().toString(36)}-${tempSeq.toString(36)}`);
}

/**
 * Download a blob into the exports cache (caller cleans up with
 * {@link discardPreviewFile}). Every file gets a folder of its own, so it
 * keeps its real name while its path stays unique: deleting one never takes
 * a file of the same name that another app still reads.
 */
export async function cacheBlobFile(
  blobId: string,
  filename: string,
  mimeType: string,
  accountId?: string,
): Promise<File> {
  void sweepStaleExportFiles();
  const dir = newTempDir();
  const url = getDownloadUrl(blobId, filename, mimeType, accountId);
  try {
    return await downloadInto(url, new File(dir, filename), dir);
  } catch (err) {
    try {
      if (dir.exists) dir.delete();
    } catch { /* the sweep gets it */ }
    throw err;
  }
}

export async function shareAttachment(
  blobId: string,
  name: string | undefined,
  type: string | undefined,
  email?: Email | null,
  // Owning account for blobs shared by another principal (Files app).
  accountId?: string,
): Promise<void> {
  assertCanDownload();
  const filename = email
    ? attachmentDownloadFilename(email, { name, type }, attachmentFileOptions())
    : safeAttachmentName(name, type);
  const mimeType = type || 'application/octet-stream';
  if (!(await confirmHandoff(filename, mimeType))) return;
  const downloaded = await cacheBlobFile(blobId, filename, mimeType, accountId);

  if (Platform.OS === 'android' && (await openWithViewer(downloaded, mimeType))) {
    // The viewer may keep reading the content URI after the activity result;
    // the daily sweep removes the file.
    return;
  }
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error(t('files.share_unavailable', 'Sharing is not available on this device'));
  }
  try {
    await Sharing.shareAsync(downloaded.uri, {
      mimeType: handoffMimeType(filename, mimeType),
      dialogTitle: filename,
    });
  } finally {
    scheduleTempCleanup(downloaded);
  }
}

// Save-to-disk variant. Android saves into a folder the user picks
// (saveIntoPickedFolder). iOS has no user-visible "Downloads" folder, so the
// file goes to the share sheet, whose "Save to Files" keeps it.
export async function downloadAttachment(
  blobId: string,
  name: string | undefined,
  type: string | undefined,
  email?: Email | null,
  // Owning account for blobs shared by another principal (Files app).
  accountId?: string,
): Promise<void> {
  const filename = email
    ? attachmentDownloadFilename(email, { name, type }, attachmentFileOptions())
    : safeAttachmentName(name, type);
  assertCanDownload();
  const mimeType = type || 'application/octet-stream';
  if (!(await confirmHandoff(filename, mimeType))) return;
  if (Platform.OS === 'android') {
    let temp: File | undefined;
    try {
      await saveIntoPickedFolder(filename, mimeType, async () => (temp = await cacheBlobFile(blobId, filename, mimeType, accountId)));
    } finally {
      if (temp) discardPreviewFile(temp);
    }
    return;
  }
  await offerFileToSave(await cacheBlobFile(blobId, filename, mimeType, accountId), filename, mimeType);
}

// The folder Download saved into last, where the folder picker opens next.
let lastSaveFolderUri: string | undefined;

/** Android's folder picker answers a cancel with this rejection. */
function pickerCancelled(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return /cancel/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`);
}

/**
 * Android's Download: the system folder picker, then a copy of `read()`'s
 * file in the folder picked, made by native code in pieces. A copy that fails
 * leaves no file there. The share sheet that Share opens offers no
 * place on the device to keep a file on most phones. Nothing happens when
 * the user cancels the picker.
 */
async function saveIntoPickedFolder(filename: string, mimeType: string, read: () => Promise<File>): Promise<void> {
  let folder: Awaited<ReturnType<typeof Directory.pickDirectoryAsync>>;
  try {
    folder = await Directory.pickDirectoryAsync(lastSaveFolderUri);
  } catch (err) {
    if (pickerCancelled(err)) return;
    throw err;
  }
  lastSaveFolderUri = folder.uri;
  const source = await read();
  const saved = folder.createFile(filename, handoffMimeType(filename, mimeType));
  const { copyToDocument } = NativeModules.BulwarkFiles as { copyToDocument(from: string, to: string): Promise<void> };
  try {
    await copyToDocument(source.uri, saved.uri);
  } catch (err) {
    deleteQuietly(saved);
    throw err;
  }
  toast.success(t('files.saved', 'Saved {name}', { name: filename }));
}

/** iOS's Download: the share sheet for a temp file, which is deleted afterwards. */
async function offerFileToSave(file: File, filename: string, mimeType: string): Promise<void> {
  try {
    if (!(await Sharing.isAvailableAsync())) {
      throw new Error(t('files.share_unavailable', 'Sharing is not available on this device'));
    }
    await Sharing.shareAsync(file.uri, {
      mimeType: handoffMimeType(filename, mimeType),
      dialogTitle: filename,
    });
  } finally {
    discardPreviewFile(file);
  }
}

/**
 * {@link downloadAttachment} for a file already on the device (an open
 * preview), without downloading it again.
 */
export async function saveLocalFileCopy(file: File, mimeType: string, filename = file.name): Promise<void> {
  assertCanDownload();
  const name = safeAttachmentName(filename, mimeType);
  if (!(await confirmHandoff(name, mimeType))) return;
  if (Platform.OS === 'android') return saveIntoPickedFolder(name, mimeType, async () => file);
  const dir = newTempDir();
  ensureDir(dir);
  const copy = new File(dir, name);
  file.copy(copy);
  await offerFileToSave(copy, name, mimeType);
}

// ─── In-app preview files ───────────────────────────────────────────────

/**
 * Download a blob for the in-app preview. Its path is unique (cacheBlobFile):
 * React Native's Image caches decoded images by URI, and two files both
 * called "photo.jpg" must not show the same picture. Remove it with
 * {@link discardPreviewFile} when the preview closes; once it went to another
 * app, leave it to the stale-file sweep instead.
 */
export async function cachePreviewFile(
  blobId: string,
  name: string | undefined,
  type: string | undefined,
  // Owning account for blobs shared by another principal (Files app).
  accountId?: string,
): Promise<File> {
  return cacheBlobFile(blobId, safeAttachmentName(name, type), type || 'application/octet-stream', accountId);
}

// Where the pickers put the copies they hand to the composer: expo-image-picker
// (library and camera) and expo-document-picker with copyToCacheDirectory.
const PICKER_CACHE_DIRS = ['ImagePicker', 'DocumentPicker'];

/**
 * Whether a compose attachment's file may be copied for a preview or handed
 * on: a file another app shared (isForeignContentUri), or a copy a picker
 * made in the app's cache. Any other file of the app (its databases, offline
 * mail, settings) never is an attachment.
 */
export function isComposeAttachmentUri(uri: string, cacheUri: string = Paths.cache.uri): boolean {
  if (/^content:/i.test(uri)) return isForeignContentUri(uri);
  const pathOf = (fileUri: string): string | null => {
    const match = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(fileUri);
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]).replace(/^\/private(?=\/)/, '');
    } catch {
      return null;
    }
  };
  const path = pathOf(uri);
  const cache = pathOf(cacheUri);
  if (!path || !cache || path.split('/').some((segment) => segment === '..' || segment === '.')) return false;
  const base = cache.endsWith('/') ? cache : `${cache}/`;
  return PICKER_CACHE_DIRS.some((dir) => path.startsWith(`${base}${dir}/`));
}

/**
 * {@link cachePreviewFile} for a file already on the device (a compose
 * attachment): copied, so the preview owns its copy and the original is never
 * deleted with it. Only for a file isComposeAttachmentUri accepts.
 */
export function copyPreviewFile(uri: string, name: string | undefined, type: string | undefined): File {
  if (!isComposeAttachmentUri(uri)) throw new Error(t('email_viewer.attachment_failed', 'Could not open attachment'));
  void sweepStaleExportFiles();
  const dir = newTempDir();
  ensureDir(dir);
  const file = new File(dir, safeAttachmentName(name, type));
  new File(uri).copy(file);
  return file;
}

/**
 * {@link cachePreviewFile} for bytes already in memory (parts unpacked on the
 * device, e.g. from winmail.dat).
 */
export function writePreviewFile(bytes: Uint8Array, name: string | undefined, type: string | undefined): File {
  void sweepStaleExportFiles();
  const dir = newTempDir();
  ensureDir(dir);
  const file = new File(dir, safeAttachmentName(name, type));
  file.create();
  file.write(bytes);
  return file;
}

/**
 * {@link cachePreviewFile} for a file that arrives in pieces (a ZIP entry
 * being unpacked): `fill` hands each to `write`. Nothing stays behind when it
 * fails.
 */
export async function writePreviewPieces(
  name: string | undefined,
  type: string | undefined,
  fill: (write: (chunk: Uint8Array) => void) => Promise<void>,
): Promise<File> {
  void sweepStaleExportFiles();
  dropOldUnpackedFiles();
  const dir = newTempDir(UNPACKED_DIR_PREFIX);
  ensureDir(dir);
  const file = new File(dir, safeAttachmentName(name, type));
  file.create();
  const handle = file.open();
  try {
    await fill((chunk) => handle.writeBytes(chunk));
  } catch (err) {
    handle.close();
    discardPreviewFile(file);
    throw err;
  }
  handle.close();
  return file;
}

/** Delete a temp file of this module together with the folder it has to itself. */
export function discardPreviewFile(file: File): void {
  try {
    const dir = file.parentDirectory;
    if (dir.name.startsWith(TEMP_DIR_PREFIX)) {
      if (dir.exists) dir.delete();
      return;
    }
  } catch { /* fall back to the file alone */ }
  deleteQuietly(file);
}

/**
 * Share an already-materialised local file (zip bundles, extracted parts).
 * `forceSheet` skips the Android viewer handoff and always shows the share
 * sheet - the explicit "Share" action, as opposed to "Open". `keep` leaves the
 * file in place afterwards, for a caller that still shows it (an open
 * preview) and removes it itself.
 */
export async function shareLocalFile(
  file: File,
  mimeType: string,
  dialogTitle?: string,
  opts: { forceSheet?: boolean; keep?: boolean } = {},
): Promise<void> {
  assertCanDownload();
  if (!(await confirmHandoff(file.name, mimeType))) {
    if (!opts.keep) discardPreviewFile(file);
    return;
  }
  if (!opts.forceSheet && Platform.OS === 'android' && (await openWithViewer(file, mimeType))) return;
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error(t('files.share_unavailable', 'Sharing is not available on this device'));
  }
  try {
    await Sharing.shareAsync(file.uri, { mimeType: handoffMimeType(file.name, mimeType), dialogTitle: dialogTitle ?? file.name });
  } finally {
    if (!opts.keep) scheduleTempCleanup(file);
  }
}

/** Write bytes to the exports cache and hand them to a viewer / the share sheet. */
export async function shareBytes(
  bytes: Uint8Array,
  filename: string,
  mimeType: string,
  opts: { forceSheet?: boolean } = {},
): Promise<void> {
  const file = writePreviewFile(bytes, filename, mimeType);
  await shareLocalFile(file, mimeType, filename, opts);
}

/** Share a blob through the share sheet only (no viewer handoff). */
export async function shareAttachmentViaSheet(
  blobId: string,
  name: string | undefined,
  type: string | undefined,
  email?: Email | null,
  accountId?: string,
): Promise<void> {
  assertCanDownload();
  const filename = email
    ? attachmentDownloadFilename(email, { name, type }, attachmentFileOptions())
    : safeAttachmentName(name, type);
  const mimeType = type || 'application/octet-stream';
  const downloaded = await cacheBlobFile(blobId, filename, mimeType, accountId);
  await shareLocalFile(downloaded, mimeType, filename, { forceSheet: true });
}

// Like downloadInto, called in the same step as `url` was read.
async function authedBlobFetch(url: string): Promise<Response> {
  const { login } = jmapClient;
  await jmapClient.ensureFreshToken();
  let r = await secureFetch(url, { headers: { Authorization: jmapClient.authHeaderFor(login) } });
  if (r.status === 401 && (await jmapClient.forceRefreshToken(login))) {
    r = await secureFetch(url, { headers: { Authorization: jmapClient.authHeaderFor(login) } });
  }
  if (!r.ok) throw new Error(t('files.download_failed_status', 'Download failed (HTTP {status})', { status: r.status }));
  return r;
}

export async function fetchRawEmail(blobId: string, accountId?: string): Promise<string> {
  const url = getDownloadUrl(blobId, 'email.eml', RFC822, accountId);
  const r = await authedBlobFetch(url);
  return r.text();
}

/** Fetch a blob's bytes with the same auth/refresh handling as the downloads. */
export async function fetchBlobBytes(
  blobId: string,
  name: string | undefined,
  type: string | undefined,
  accountId?: string,
): Promise<Uint8Array> {
  const url = getDownloadUrl(blobId, name ?? 'blob', type ?? 'application/octet-stream', accountId);
  const r = await authedBlobFetch(url);
  return new Uint8Array(await r.arrayBuffer());
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return global.btoa ? global.btoa(binary) : btoa(binary);
}

function base64PrefixBytes(b64: string, count: number): Uint8Array {
  const slice = b64.slice(0, Math.ceil(count / 3) * 4);
  try {
    const bin = global.atob ? global.atob(slice) : atob(slice);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/**
 * Resolve an inline (cid) image part to a `data:` URI for the body WebView.
 * Small parts are fetched into memory; larger ones are streamed to a cache
 * file and base64-encoded natively (the JS thread would otherwise stall for
 * seconds on a multi-megabyte photo). The MIME is sniffed from the bytes so
 * `application/octet-stream` image parts still render (#543).
 */
export async function fetchInlineImageDataUri(
  att: Pick<Attachment, 'blobId' | 'name' | 'type' | 'size'>,
  accountId?: string,
): Promise<string | null> {
  if (!att.blobId) return null;
  if (!att.size || att.size <= MAX_IN_MEMORY_INLINE_IMAGE_BYTES) {
    const buf = await jmapClient.fetchBlobArrayBuffer(att.blobId, att.name, att.type, accountId);
    const bytes = new Uint8Array(buf);
    const mime = sniffImageMime(bytes, att.type);
    return `data:${mime};base64,${bytesToBase64(bytes)}`;
  }
  const file = await cacheBlobFile(
    att.blobId,
    `inline-${att.blobId.replace(/[^a-z0-9]/gi, '_')}`,
    att.type || 'application/octet-stream',
    accountId,
  );
  try {
    const b64 = await file.base64();
    const mime = sniffImageMime(base64PrefixBytes(b64, 16), att.type);
    return `data:${mime};base64,${b64}`;
  } finally {
    discardPreviewFile(file);
  }
}

function safeFilename(subject: string | undefined): string {
  const base = (subject ?? 'email').replace(/[^\w\s-]/g, '').trim().slice(0, 60) || 'email';
  return `${base}.eml`;
}

export async function shareEmailEml(
  blobId: string,
  email?: Email | null,
  subjectFallback?: string,
  // Owning account when the message lives in a shared/group mailbox.
  accountId?: string,
): Promise<void> {
  assertCanExport();
  const filename = email
    ? emailExportFilename(email, emailFileOptions())
    : safeFilename(subjectFallback);
  const downloaded = await cacheBlobFile(blobId, filename, RFC822, accountId);
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error(t('files.share_unavailable', 'Sharing is not available on this device'));
  }
  try {
    await Sharing.shareAsync(downloaded.uri, {
      mimeType: RFC822,
      dialogTitle: 'Share email',
      UTI: 'public.email-message',
    });
  } finally {
    scheduleTempCleanup(downloaded);
  }
}
