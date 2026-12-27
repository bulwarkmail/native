import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The files written, by path, and what went to another app.
const { files, handed } = vi.hoisted(() => ({ files: new Map<string, number>(), handed: [] as string[] }));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios', Version: '18.0', select: (o: Record<string, unknown>) => o.ios },
  Alert: { alert: vi.fn() },
  NativeModules: {},
  NativeEventEmitter: class { addListener() { return { remove: () => undefined }; } },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  Appearance: { getColorScheme: () => 'light', addChangeListener: () => ({ remove: () => undefined }) },
  Dimensions: { get: () => ({ width: 0, height: 0 }) },
}));
vi.mock('expo-file-system', () => {
  class Directory {
    uri: string;
    exists = true;
    constructor(parent: { uri: string }, public name: string) { this.uri = `${parent.uri}${name}/`; }
    create() {}
    delete() { for (const uri of [...files.keys()]) if (uri.startsWith(this.uri)) files.delete(uri); }
    list() { return []; }
  }
  class File {
    uri: string;
    exists = true;
    constructor(public parentDirectory: Directory, public name: string) { this.uri = `${parentDirectory.uri}${name}`; }
    get size() { return files.get(this.uri) ?? 0; }
    create() { files.set(this.uri, 0); }
    delete() { files.delete(this.uri); }
    write(b: Uint8Array) { files.set(this.uri, b.length); }
    open() {
      return { writeBytes: (b: Uint8Array) => files.set(this.uri, this.size + b.length), close: () => undefined };
    }
    async text() { return `${this.size} bytes`; }
    async bytes() { return new Uint8Array(this.size); }
  }
  return { File, Directory, Paths: { cache: { uri: 'file:///cache/', list: () => [] } } };
});
vi.mock('expo-sharing', () => ({
  isAvailableAsync: async () => true,
  shareAsync: async (uri: string) => { handed.push(uri.slice(uri.lastIndexOf('/') + 1)); },
}));
vi.mock('../../../lib/pdf-pages', () => ({ closePdfPages: () => undefined, openPdfPages: async () => 1, PdfOpenError: class extends Error {} }));
vi.mock('../../../theme/colors', () => ({ useColors: () => ({}), useResolvedTheme: () => 'light' }));
vi.mock('../use-body-override', () => ({ emlPreviewFromBytes: async () => ({}) }));

import { Alert } from 'react-native';
import JSZip from 'jszip';
import { FILE_PREVIEW_MAX_BYTES } from '../../../lib/file-preview';
import { ZipEntryDamagedError } from '../../../lib/zip-entry';
import { openZip } from '../../../lib/zip-preview';
import { renderHook, unmountAllHooks } from '../structured-mail/__tests__/render-native';
import { UNPACK_MAX_BYTES, useFilePreview, useNestedFilePreview, type PreviewSource } from '../use-file-preview';

const TOO_LARGE = 'This file is too large to preview.';
const LIMIT = FILE_PREVIEW_MAX_BYTES.text;

/** A file of an archive that unpacks to `bytes`; `asked` gets each limit it was unpacked with. */
function entry(name: string, bytes: number, stated: number | undefined, asked: number[]): PreviewSource {
  return {
    from: 'archive',
    name,
    type: '',
    size: stated,
    unpack: async (maxBytes, write) => {
      asked.push(maxBytes);
      const zip = new JSZip();
      zip.file('f', new Uint8Array(bytes));
      const archive = await openZip(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }));
      await archive.unpack('f', maxBytes, write);
    },
  };
}

beforeEach(() => {
  files.clear();
  handed.length = 0;
});
afterEach(unmountAllHooks);

describe('a file inside an archive', () => {
  it('is shown when it is within the limit', async () => {
    const hook = renderHook(() => useFilePreview());
    void hook.current.open(entry('a.txt', 1000, 1000, []));
    await vi.waitFor(() => expect(hook.current.modalProps.item).toMatchObject({ kind: 'text', text: '1000 bytes' }));
  });

  it('is not unpacked when the archive states a size over the limit, and still opens in another app', async () => {
    const asked: number[] = [];
    const hook = renderHook(() => useFilePreview());
    await hook.current.open(entry('a.txt', LIMIT + 1, LIMIT + 1, asked));
    expect(hook.current.modalProps.item).toMatchObject({ kind: 'none', notice: TOO_LARGE });
    expect(hook.current.modalProps.loading).toBe(false);
    expect(asked).toEqual([]);

    hook.current.modalProps.onOpenExternal();
    await vi.waitFor(() => expect(handed).toEqual(['a.txt']));
    expect(asked).toEqual([UNPACK_MAX_BYTES]);
    expect([...files.values()]).toEqual([LIMIT + 1]);
  });

  it('stops at the limit when the stated size is too small, and leaves no file behind', async () => {
    const asked: number[] = [];
    const hook = renderHook(() => useFilePreview());
    void hook.current.open(entry('a.txt', LIMIT * 4, 10, asked));
    await vi.waitFor(() => expect(hook.current.modalProps.item).toMatchObject({ kind: 'none', notice: TOO_LARGE }));
    expect(asked).toEqual([LIMIT]);
    expect(files.size).toBe(0);
  });

  it('that is an archive itself has the limit of archives', async () => {
    const asked: number[] = [];
    const hook = renderHook(() => useFilePreview());
    void hook.current.open(entry('inner.zip', 100, 100, asked));
    await vi.waitFor(() => expect(asked).toEqual([FILE_PREVIEW_MAX_BYTES.archive]));
    await hook.current.open(entry('inner.zip', 100, FILE_PREVIEW_MAX_BYTES.archive + 1, asked));
    expect(hook.current.modalProps.item).toMatchObject({ kind: 'none', notice: TOO_LARGE });
    expect(asked).toHaveLength(1);
  });

  it('without a preview goes to another app, unless it is too large to unpack', async () => {
    const asked: number[] = [];
    const hook = renderHook(() => useFilePreview());
    await hook.current.open(entry('a.docx', 2000, 2000, asked));
    expect(handed).toEqual(['a.docx']);
    await expect(hook.current.open(entry('b.docx', 2000, UNPACK_MAX_BYTES + 1, asked))).rejects.toThrow('Too large');
    expect(asked).toEqual([UNPACK_MAX_BYTES]);
    expect(handed).toHaveLength(1);
  });

  it('stops being unpacked when the preview is closed', async () => {
    // As in React Native, where setImmediate goes before any timer or touch.
    vi.stubGlobal('setImmediate', (fn: (...args: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => fn(...args)));
    try {
      const total = 40 * 1024 * 1024;
      let written = 0;
      let settled = false;
      const source = entry('a.txt', total, total, []) as Extract<PreviewSource, { from: 'archive' }>;
      const hook = renderHook(() => useFilePreview());
      await hook.current.open({
        ...source,
        unpack: (maxBytes, write) => source.unpack(maxBytes, (chunk) => {
          if (written === 0) setTimeout(() => hook.current.modalProps.onClose(), 0);
          write(chunk);
          written += chunk.length;
        }).finally(() => { settled = true; }),
      });
      hook.current.modalProps.onOpenExternal();
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 5000 });
      expect(written).toBeLessThan(total / 2);
      await vi.waitFor(() => expect(files.size).toBe(0));
      expect(handed).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('without a preview goes nowhere when the archive is closed while it is unpacked', async () => {
    const hook = renderHook(() => {
      const outer = useFilePreview();
      return { outer, nested: useNestedFilePreview(outer.modalProps.item) };
    });
    const zip = await new JSZip().file('f', 'x').generateAsync({ type: 'uint8array' });
    const openArchive = async () => {
      void hook.current.outer.open({ from: 'bytes', name: 'a.zip', type: 'application/zip', bytes: zip });
      await vi.waitFor(() => expect(hook.current.outer.modalProps.item).not.toBeNull());
    };
    const source = entry('a.docx', 100, 100, []) as Extract<PreviewSource, { from: 'archive' }>;

    await openArchive();
    await hook.current.nested.open({
      ...source,
      unpack: (maxBytes, write) => {
        hook.current.outer.modalProps.onClose();
        return source.unpack(maxBytes, write);
      },
    });
    expect(handed).toEqual([]);

    await openArchive();
    await hook.current.nested.open(source);
    expect(handed).toEqual(['a.docx']);
  });

  it('that is not what the archive says of it is called unreadable', async () => {
    const hook = renderHook(() => useFilePreview());
    const damaged = entry('a.docx', 10, 10, []);
    const unpack = async () => { throw new ZipEntryDamagedError('uncompressed data size mismatch'); };
    await expect(hook.current.open({ ...damaged, unpack } as PreviewSource)).rejects.toThrow("This archive can't be opened here.");
  });

  it('named ".." is written under a name of its own', async () => {
    const hook = renderHook(() => useFilePreview());
    await hook.current.open({ ...entry('..', 10, 10, []), type: 'application/x-thing' });
    expect(handed).toEqual(['attachment.xthing']);
  });

  it('says why it could not be opened when it turns out too large to unpack', async () => {
    const hook = renderHook(() => useFilePreview());
    await hook.current.open(entry('a.txt', 10, UNPACK_MAX_BYTES + 1, []));
    hook.current.modalProps.onOpenExternal();
    await vi.waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Could not open the file', 'Too large'));
    expect(hook.current.modalProps.loading).toBe(false);
  });
});
