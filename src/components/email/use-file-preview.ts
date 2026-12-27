import React from 'react';
import { Alert, Platform } from 'react-native';
import { File } from 'expo-file-system';
import type { Email } from '../../api/types';
import {
  cachePreviewFile, copyPreviewFile, discardPreviewFile, saveLocalFileCopy, shareAttachment,
  shareBytes, shareLocalFile, writePreviewFile, writePreviewPieces,
} from '../../lib/email-export';
import {
  exceedsPreviewLimit, FILE_PREVIEW_MAX_BYTES, filePreviewKind, inAppPreviewKind, type FilePreviewOptions,
} from '../../lib/file-preview';
import type { PreviewKind } from '../../lib/file-preview';
import { markdownToHtml } from '../../lib/markdown-html';
import { imageViewerHtml, mediaViewerHtml, pdfViewerHtml, type ViewerColors } from '../../lib/preview-viewer-html';
import { closePdfPages, openPdfPages, PdfOpenError } from '../../lib/pdf-pages';
import { openZip, ZipEncryptedError } from '../../lib/zip-preview';
import { ZipEntryDamagedError, ZipEntryTooLargeError } from '../../lib/zip-entry';
import { useLocaleStore } from '../../stores/locale-store';
import { useColors, useResolvedTheme } from '../../theme/colors';
import type { PreviewItem } from './AttachmentPreviewModal';
import type { UnpackPart } from './PreviewPartList';
import { emlPreviewFromBytes } from './use-body-override';

/**
 * Most of an archive's file that is unpacked for another app, onto the
 * device's storage. The preview stops earlier, at FILE_PREVIEW_MAX_BYTES.
 */
export const UNPACK_MAX_BYTES = 250 * 1024 * 1024;

export const PREVIEW_OPTIONS: FilePreviewOptions = { platform: Platform.OS === 'ios' ? 'ios' : 'android' };

interface PreviewSourceBase {
  /** Display name, shown in the header and given to the cached copy. */
  name: string;
  type: string;
  size?: number | null;
  /** Name for "Download" (the attachment filename template); defaults to `name`. */
  saveName?: string;
}

/** Where a previewed file comes from. */
export type PreviewSource = PreviewSourceBase & (
  | { from: 'blob'; blobId: string; accountId?: string; email?: Email | null }
  | { from: 'bytes'; bytes: Uint8Array }
  | { from: 'archive'; unpack: UnpackPart }
  | { from: 'local'; uri: string }
);

/** The preview a tap on `source` opens, or 'none' when it goes to another app. */
export function previewKindOf(source: Pick<PreviewSource, 'name' | 'type' | 'size'>): PreviewKind {
  return inAppPreviewKind(source, PREVIEW_OPTIONS);
}

/**
 * Whether a file inside an archive has a preview but is, by the size the
 * archive states, too large for it. It is not unpacked then until the user
 * asks for it in another app.
 */
function tooLargeInArchive(source: PreviewSource): boolean {
  return source.from === 'archive' && exceedsPreviewLimit(filePreviewKind(source, PREVIEW_OPTIONS), source.size);
}

/**
 * Copy the source into a preview folder of its own (see cachePreviewFile). A
 * file inside an archive is unpacked up to `maxBytes`, and only while it is
 * `wanted`.
 */
async function materialize(
  source: PreviewSource,
  maxBytes = UNPACK_MAX_BYTES,
  wanted: () => boolean = () => true,
): Promise<File> {
  switch (source.from) {
    case 'blob':
      return cachePreviewFile(source.blobId, source.name, source.type, source.accountId);
    case 'bytes':
      return writePreviewFile(source.bytes, source.name, source.type);
    case 'archive': {
      const limit = Math.min(maxBytes, UNPACK_MAX_BYTES);
      if ((source.size ?? 0) > limit) throw new ZipEntryTooLargeError(source.name);
      return writePreviewPieces(source.name, source.type, (write) => source.unpack(limit, (chunk) => {
        if (!wanted()) throw new Error('The preview was closed');
        write(chunk);
      }));
    }
    case 'local':
      return copyPreviewFile(source.uri, source.name, source.type);
  }
}

/**
 * Hand a file the app doesn't show to the app that owns its type ("Open
 * with"). One in an archive only while it is `wanted`: unpacking takes time.
 */
async function handOff(source: PreviewSource, wanted: () => boolean): Promise<void> {
  switch (source.from) {
    case 'blob':
      return shareAttachment(source.blobId, source.name, source.type, source.email, source.accountId);
    case 'bytes':
      return shareBytes(source.bytes, source.name, source.type);
    case 'archive': {
      let file: File;
      try {
        file = await materialize(source, UNPACK_MAX_BYTES, wanted);
      } catch (e) {
        if (!wanted()) return;
        throw e;
      }
      if (!wanted()) return discardPreviewFile(file);
      return shareLocalFile(file, source.type, source.name);
    }
    case 'local':
      // A copy, so the cleanup after the hand-off never removes the original.
      return shareLocalFile(copyPreviewFile(source.uri, source.name, source.type), source.type, source.name);
  }
}

// The viewer page sits next to the file it shows (see preview-viewer-html).
function writeViewer(local: File, html: string): string {
  const page = new File(local.parentDirectory, '__preview.html');
  if (page.exists) page.delete();
  page.create();
  page.write(html);
  return page.uri;
}

interface Notices {
  tooLarge: string;
  pdfProtected: string;
  pdfUnreadable: string;
  zipProtected: string;
  zipUnreadable: string;
}

async function buildItem(
  kind: Exclude<PreviewKind, 'none'>,
  source: PreviewSource,
  local: File,
  notices: Notices,
  colors: ViewerColors,
): Promise<PreviewItem> {
  const base = { name: source.name, mimeType: source.type };
  // The source may not know its size; the copy does.
  if (exceedsPreviewLimit(kind, local.size)) return { ...base, kind: 'none', notice: notices.tooLarge };
  switch (kind) {
    case 'text':
      return { ...base, kind, text: await local.text() };
    case 'markdown':
      return { ...base, kind, html: markdownToHtml(await local.text()) };
    case 'html':
      return { ...base, kind, html: await local.text() };
    case 'eml':
      return { ...base, kind, eml: await emlPreviewFromBytes(await local.bytes()) };
    case 'archive':
      try {
        return { ...base, kind, archive: await openZip(await local.bytes()) };
      } catch (e) {
        return { ...base, kind: 'none', notice: e instanceof ZipEncryptedError ? notices.zipProtected : notices.zipUnreadable };
      }
    case 'image':
      return { ...base, kind, fileUri: local.uri, viewerUri: writeViewer(local, imageViewerHtml(local.name, colors)) };
    case 'video':
    case 'audio':
      return { ...base, kind, fileUri: local.uri, viewerUri: writeViewer(local, mediaViewerHtml(kind, local.name, colors)) };
    case 'pdf': {
      // iOS's WebView shows the PDF itself; Android renders its pages.
      if (Platform.OS !== 'android') return { ...base, kind, fileUri: local.uri };
      try {
        const pages = await openPdfPages(local.uri);
        return { ...base, kind, fileUri: local.uri, viewerUri: writeViewer(local, pdfViewerHtml(local.name, pages, colors)) };
      } catch (e) {
        const protectedPdf = e instanceof PdfOpenError && e.reason === 'protected';
        return { ...base, kind: 'none', notice: protectedPdf ? notices.pdfProtected : notices.pdfUnreadable };
      }
    }
    default:
      return { ...base, kind, fileUri: local.uri };
  }
}

/**
 * One in-app preview: picks how a file is shown, downloads it once into a
 * temp folder of its own, and serves Open with, Share and Download from that
 * copy. Files the app can't show go straight to another app. The copy is
 * deleted when the preview closes or the next one opens, unless another app
 * got it, which may still be reading it; the stale-export sweep removes
 * those. Used by every place that opens a file: the reader's chips, the
 * list's chips, the Files tab and compose.
 *
 * Render `<AttachmentPreviewModal {...preview.modalProps} />` next to it.
 */
export function useFilePreview(opts: {
  /** Called when the preview closes: the close button, or a download that failed. */
  onClose?: () => void;
} = {}) {
  const t = useLocaleStore((s) => s.t);
  const c = useColors();
  const scheme = useResolvedTheme();
  // Read when a preview is built; the viewer page keeps the theme it opened with.
  const viewerColors: ViewerColors = { scheme, background: c.background, text: c.text, textMuted: c.textMuted, surface: c.surface };
  const colors = React.useRef(viewerColors);
  colors.current = viewerColors;
  const onCloseRef = React.useRef(opts.onClose);
  onCloseRef.current = opts.onClose;
  const [item, setItem] = React.useState<PreviewItem | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [title, setTitle] = React.useState('');
  const source = React.useRef<PreviewSource | null>(null);
  const session = React.useRef<{ file: File; handedOff: boolean } | null>(null);
  // Bumped whenever a preview ends, so a download that finishes after its
  // preview was closed is dropped instead of reopening it.
  const seq = React.useRef(0);
  const busy = React.useRef(false);

  const end = React.useCallback(() => {
    seq.current += 1;
    const open = session.current;
    session.current = null;
    if (!open) return;
    closePdfPages(open.file.uri);
    if (!open.handedOff) discardPreviewFile(open.file);
  }, []);
  React.useEffect(() => end, [end]);

  /** Close without telling the owner (it closed the preview itself). */
  const reset = React.useCallback(() => {
    end();
    source.current = null;
    setItem(null);
    setLoading(false);
  }, [end]);

  const close = React.useCallback(() => {
    reset();
    onCloseRef.current?.();
  }, [reset]);

  /** `e` with a text for the user where it is a file that can't be unpacked. */
  const readable = React.useCallback((e: unknown) => {
    if (e instanceof ZipEntryTooLargeError) return new Error(t('composeRecentLimit.too_large', 'Too large'));
    if (e instanceof ZipEntryDamagedError) {
      return new Error(t('email_viewer.preview.archive_unreadable', "This archive can't be opened here."));
    }
    return e;
  }, [t]);

  /**
   * Show `src` in the preview, or hand it to another app when the preview
   * can't show it. The promise settles once that hand-off is done (and
   * rejects when it fails); a preview resolves at once.
   */
  const open = React.useCallback((src: PreviewSource): Promise<void> => {
    const kind = previewKindOf(src);
    const tooLarge: PreviewItem = {
      kind: 'none', name: src.name, mimeType: src.type, notice: t('files.preview_too_large', 'This file is too large to preview.'),
    };
    if (kind === 'none') {
      if (!tooLargeInArchive(src)) {
        const mine = seq.current;
        return handOff(src, () => mine === seq.current).catch((e) => { throw readable(e); });
      }
      end();
      source.current = src;
      setTitle(src.name);
      setItem(tooLarge);
      setLoading(false);
      return Promise.resolve();
    }
    end();
    source.current = src;
    const mine = seq.current;
    const current = () => mine === seq.current;
    setTitle(src.name);
    setItem(null);
    setLoading(true);
    void (async () => {
      try {
        const local = await materialize(src, FILE_PREVIEW_MAX_BYTES[kind], current);
        if (!current()) {
          discardPreviewFile(local);
          return;
        }
        session.current = { file: local, handedOff: false };
        const next = await buildItem(kind, src, local, {
          tooLarge: tooLarge.notice ?? '',
          pdfProtected: t(
            'email_viewer.preview.pdf_protected',
            'This PDF is password-protected. Open it in another app to enter the password.',
          ),
          pdfUnreadable: t('email_viewer.preview.pdf_unreadable', "This PDF can't be shown here."),
          zipProtected: t(
            'email_viewer.preview.archive_protected',
            'This archive is password-protected. Open it in another app to enter the password.',
          ),
          zipUnreadable: t('email_viewer.preview.archive_unreadable', "This archive can't be opened here."),
        }, colors.current);
        if (current()) setItem(next);
        // Closed while the PDF was opening: end() ran before the document was.
        else closePdfPages(local.uri);
      } catch (e) {
        if (!current()) return;
        if (e instanceof ZipEntryTooLargeError) {
          setItem(tooLarge);
          return;
        }
        close();
        const shown = readable(e);
        Alert.alert(t('files.preview_error', 'Failed to load preview'), shown instanceof Error ? shown.message : String(shown));
      } finally {
        if (current()) setLoading(false);
      }
    })();
    return Promise.resolve();
  }, [end, close, readable, t]);

  // The preview's own buttons, all on the downloaded copy. A file too large
  // for the preview has none yet: it is unpacked now.
  const act = React.useCallback((run: (local: File, src: PreviewSource) => Promise<void>, handsOff: boolean, failTitle: string) => {
    const src = source.current;
    if (!src || busy.current || (!session.current && src.from !== 'archive')) return;
    busy.current = true;
    const mine = seq.current;
    const current = () => mine === seq.current;
    void (async () => {
      try {
        if (!session.current) {
          setLoading(true);
          let file: File | null = null;
          try {
            file = await materialize(src, UNPACK_MAX_BYTES, current);
          } catch (e) {
            if (current()) throw e;
          } finally {
            if (current()) setLoading(false);
          }
          if (!file || !current()) {
            if (file) discardPreviewFile(file);
            return;
          }
          session.current = { file, handedOff: false };
        }
        // Another app may keep reading the file after the sheet or viewer returns.
        if (handsOff) session.current.handedOff = true;
        await run(session.current.file, src);
      } catch (e) {
        const shown = readable(e);
        Alert.alert(failTitle, shown instanceof Error ? shown.message : String(shown));
      } finally {
        busy.current = false;
      }
    })();
  }, [readable]);

  const modalProps = React.useMemo(() => ({
    item,
    loading,
    title,
    onClose: close,
    onOpenExternal: () => act(
      (local, src) => shareLocalFile(local, src.type, src.name, { keep: true }),
      true,
      t('files.open_error', 'Could not open the file'),
    ),
    onShare: () => act(
      (local, src) => shareLocalFile(local, src.type, src.name, { forceSheet: true, keep: true }),
      true,
      t('files.share_file_error', 'Could not share the file'),
    ),
    onDownload: () => act(
      (local, src) => saveLocalFileCopy(local, src.type, src.saveName ?? src.name),
      false,
      t('files.download_error', 'Failed to download'),
    ),
  }), [item, loading, title, close, act, t]);

  return { open, close, reset, modalProps };
}

/**
 * The preview for the files inside `item`, the file another preview shows. It
 * ends with that one: a file still being unpacked goes nowhere any more.
 */
export function useNestedFilePreview(item: PreviewItem | null) {
  const nested = useFilePreview();
  const { reset } = nested;
  React.useEffect(() => reset, [item, reset]);
  return nested;
}
