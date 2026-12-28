import { describe, it, expect, vi, beforeEach } from 'vitest';

// Platform.OS is flipped per test, so hoist a mutable object into the module
// mock rather than using the fixed 'android' stub from test-setup.
const { platform, nativeModules, alert } = vi.hoisted(() => ({
  platform: { OS: 'android' as string, Version: 33 },
  // BulwarkBuild.distribution names the flavour (lib/platform-capabilities).
  nativeModules: {} as Record<string, unknown>,
  alert: { answer: 'Cancel' as string, calls: [] as Array<{ title: string; message: string }> },
}));

vi.mock('react-native', () => ({
  Platform: platform,
  NativeModules: nativeModules,
  // Presses the button named alert.answer.
  Alert: {
    alert: (title: string, message: string, buttons: Array<{ text: string; onPress?: () => void }>) => {
      alert.calls.push({ title, message });
      buttons.find((b) => b.text === alert.answer)?.onPress?.();
    },
  },
  NativeEventEmitter: class {
    addListener() {
      return { remove: () => undefined };
    }
  },
}));

// What the mocked file system was asked to do: deleted and copied paths, and
// directory listings (by directory uri) for the stale-file sweep.
const { fsState } = vi.hoisted(() => ({
  fsState: {
    deleted: [] as string[],
    copies: [] as Array<[string, string]>,
    listings: new Map<string, Array<{ uri: string }>>(),
    // Android's folder picker: what it answers, and what was saved there.
    picker: { cancel: false, asked: [] as Array<string | undefined> },
    saved: [] as Array<{ folder: string; name: string; mimeType: string | null; from?: string }>,
  },
}));

// A `File` that records both URL forms, so tests can assert which one each
// handoff path was given: expo-sharing needs `file://`, an Intent needs
// `content://`.
vi.mock('expo-file-system', () => {
  class File {
    name: string;
    uri: string;
    contentUri: string;
    exists = true;
    modificationTime: number | null = null;
    private parent: { uri: string };
    constructor(dir: { uri: string }, name: string) {
      this.parent = dir;
      this.name = name;
      this.uri = `${dir.uri}${name}`;
      this.contentUri = `content://org.bulwarkmail.mobile.FileSystemFileProvider/${name}`;
    }
    get parentDirectory() { return this.parent; }
    create() {}
    delete() { fsState.deleted.push(this.uri); }
    write() {}
    copy(dest: { uri: string }) { fsState.copies.push([this.uri, dest.uri]); }
    async bytes() { return new Uint8Array(3); }
    open() { return { writeBytes: () => undefined, close: () => undefined }; }
    static downloadFileAsync = vi.fn(async () => undefined);
  }
  class Directory {
    uri: string;
    name: string;
    exists = true;
    size: number | null = null;
    constructor(parent: { uri: string }, name: string) {
      this.name = name;
      this.uri = `${parent.uri}${name}/`;
    }
    create() {}
    delete() { fsState.deleted.push(this.uri); }
    list() {
      return (fsState.listings.get(this.uri) ?? []).filter((e) => !fsState.deleted.includes(e.uri));
    }
    createFile(name: string, mimeType: string | null) {
      const folder = this.uri;
      const document = { folder, name, mimeType };
      fsState.saved.push(document);
      return { uri: `${folder}${name}`, exists: true, delete: () => { fsState.saved.splice(fsState.saved.indexOf(document), 1); } };
    }
    static pickDirectoryAsync = vi.fn(async (initialUri?: string) => {
      fsState.picker.asked.push(initialUri);
      if (fsState.picker.cancel) throw Object.assign(new Error('The file picker was cancelled by the user'), { code: 'ERR_PICKER_CANCELLED' });
      return new Directory({ uri: 'content://tree/' }, 'Download');
    });
  }
  return {
    File,
    Directory,
    Paths: {
      cache: { uri: 'file:///cache/', list: () => fsState.listings.get('file:///cache/') ?? [] },
      document: { uri: 'file:///documents/', list: () => fsState.listings.get('file:///documents/') ?? [] },
    },
  };
});

vi.mock('expo-intent-launcher', () => ({
  startActivityAsync: vi.fn(async () => ({ resultCode: -1 })),
}));

vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(async () => true),
  shareAsync: vi.fn(async () => undefined),
}));

vi.mock('../client-cert', () => ({
  getClientCertAlias: vi.fn(async () => null),
  secureFetch: vi.fn(),
}));

const { jmapClientMock } = vi.hoisted(() => ({
  jmapClientMock: {
    authHeader: 'Bearer token',
    login: { serverUrl: 'https://mail.example.com', username: 'user' },
    // As the client does: only for the login it holds now.
    authHeaderFor(login: unknown) {
      if (login !== this.login) throw Object.assign(new Error('Another account was opened'), { name: 'SessionSupersededError' });
      return this.authHeader;
    },
    ensureFreshToken: vi.fn(async () => undefined),
    forceRefreshToken: vi.fn(async () => false),
  },
}));

vi.mock('../../api/jmap-client', () => ({
  jmapClient: jmapClientMock,
}));

vi.mock('../../api/blob', () => ({
  getDownloadUrl: vi.fn((blobId: string, name: string) => `https://mail.example.com/${blobId}/${name}`),
  isStaleUploadCopy: (name: string) => name.startsWith('upload-old-'),
}));

import * as IntentLauncher from 'expo-intent-launcher';
import * as Sharing from 'expo-sharing';
import { File, Directory } from 'expo-file-system';
import { getDownloadUrl } from '../../api/blob';
import {
  shareAttachment, downloadAttachment, cachePreviewFile, discardPreviewFile, saveLocalFileCopy,
  shareLocalFile, writePreviewFile, writePreviewPieces,
} from '../email-export';

/** A temp file's path: a folder of its own in the exports cache. */
const tempFile = (name: string) => expect.stringMatching(
  new RegExp(`^file:///cache/bulwark-exports/preview-[^/]+/${name.replace('.', '\\.')}$`),
);
const tempDir = expect.stringMatching(/^file:\/\/\/cache\/bulwark-exports\/preview-[^/]+\/$/);

const VIEW = 'android.intent.action.VIEW';
const FLAG_GRANT_READ_URI_PERMISSION = 0x00000001;

describe('shareAttachment (preview)', () => {
  beforeEach(() => {
    platform.OS = 'android';
    vi.mocked(IntentLauncher.startActivityAsync).mockClear().mockResolvedValue({ resultCode: -1 });
    vi.mocked(Sharing.shareAsync).mockClear();
  });

  it('hands the file to a viewer app via a VIEW intent on Android', async () => {
    await shareAttachment('blob-1', 'report.pdf', 'application/pdf');

    expect(IntentLauncher.startActivityAsync).toHaveBeenCalledWith(VIEW, {
      data: 'content://org.bulwarkmail.mobile.FileSystemFileProvider/report.pdf',
      type: 'application/pdf',
      flags: FLAG_GRANT_READ_URI_PERMISSION,
    });
    // The share sheet is what the direct handoff exists to avoid.
    expect(Sharing.shareAsync).not.toHaveBeenCalled();
  });

  it('falls back to the share sheet when no app handles the type', async () => {
    vi.mocked(IntentLauncher.startActivityAsync).mockRejectedValue(
      new Error('No Activity found to handle Intent'),
    );

    await shareAttachment('blob-2', 'weird.xyz', 'application/x-weird');

    // file:// — expo-sharing rejects content:// URLs outright.
    expect(Sharing.shareAsync).toHaveBeenCalledWith(tempFile('weird.xyz'), {
      mimeType: 'application/x-weird',
      dialogTitle: 'weird.xyz',
    });
  });

  it('keeps a file shared a second time until the second app had time to read it', async () => {
    vi.mocked(IntentLauncher.startActivityAsync).mockRejectedValue(new Error('No Activity found to handle Intent'));
    vi.useFakeTimers();
    try {
      fsState.deleted.length = 0;
      await shareAttachment('blob-2', 'weird.xyz', 'application/x-weird');
      vi.advanceTimersByTime(50_000);
      await shareAttachment('blob-2', 'weird.xyz', 'application/x-weird');
      vi.advanceTimersByTime(10_000);

      const [[first], [second]] = vi.mocked(Sharing.shareAsync).mock.calls;
      expect(first).not.toBe(second);
      expect(fsState.deleted).toEqual([first.replace('weird.xyz', '')]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a download failure instead of silently falling back', async () => {
    const { File } = await import('expo-file-system');
    vi.mocked(File.downloadFileAsync).mockRejectedValueOnce(new Error('Download failed: 404'));

    await expect(shareAttachment('blob-3', 'gone.pdf', 'application/pdf')).rejects.toThrow(
      'Download failed: 404',
    );
    expect(IntentLauncher.startActivityAsync).not.toHaveBeenCalled();
  });

  it('refreshes the token before downloading and retries once after a 401', async () => {
    const { File } = await import('expo-file-system');
    jmapClientMock.ensureFreshToken.mockClear();
    jmapClientMock.forceRefreshToken.mockClear().mockResolvedValueOnce(true);
    vi.mocked(File.downloadFileAsync).mockClear()
      .mockRejectedValueOnce(new Error('Download failed: 401'))
      .mockResolvedValueOnce(undefined as never);

    await shareAttachment('blob-6', 'report.pdf', 'application/pdf');

    expect(jmapClientMock.ensureFreshToken).toHaveBeenCalledTimes(1);
    expect(jmapClientMock.forceRefreshToken).toHaveBeenCalledTimes(1);
    expect(jmapClientMock.forceRefreshToken).toHaveBeenCalledWith(jmapClientMock.login);
    expect(File.downloadFileAsync).toHaveBeenCalledTimes(2);
    expect(IntentLauncher.startActivityAsync).toHaveBeenCalledTimes(1);
  });

  it('keeps a download with the account it was started for', async () => {
    const { File } = await import('expo-file-system');
    vi.mocked(File.downloadFileAsync).mockClear();
    const { login } = jmapClientMock;
    jmapClientMock.ensureFreshToken.mockImplementationOnce(async () => {
      jmapClientMock.login = { serverUrl: 'https://mail.example.net', username: 'other' };
      return undefined;
    });
    try {
      await expect(shareAttachment('blob-8', 'x.pdf', 'application/pdf')).rejects.toMatchObject({ name: 'SessionSupersededError' });
    } finally {
      jmapClientMock.login = login;
    }
    expect(File.downloadFileAsync).not.toHaveBeenCalled();
  });

  it('gives up when the 401 persists after a refresh', async () => {
    const { File } = await import('expo-file-system');
    jmapClientMock.forceRefreshToken.mockClear().mockResolvedValueOnce(false);
    vi.mocked(File.downloadFileAsync).mockRejectedValueOnce(new Error('Download failed: 401'));

    await expect(shareAttachment('blob-7', 'x.pdf', 'application/pdf')).rejects.toThrow('401');
  });

  it('uses the share sheet on iOS', async () => {
    platform.OS = 'ios';

    await shareAttachment('blob-4', 'photo.jpg', 'image/jpeg');

    expect(IntentLauncher.startActivityAsync).not.toHaveBeenCalled();
    expect(Sharing.shareAsync).toHaveBeenCalledWith(tempFile('photo.jpg'), {
      mimeType: 'image/jpeg',
      dialogTitle: 'photo.jpg',
    });
  });
});

// The native copy into a picked folder: notes on the document what it got.
const copyToDocument = vi.fn(async (from: string, to: string) => {
  const document = fsState.saved.find((d) => `${d.folder}${d.name}` === to);
  if (document) document.from = from;
});
beforeEach(() => { nativeModules.BulwarkFiles = { copyToDocument }; });

describe('writePreviewPieces', () => {
  const MB = 1024 * 1024;
  const unpacked = (stamp: string, size: number) => Object.assign(
    new Directory({ uri: 'file:///cache/bulwark-exports/' } as never, `preview-unpacked-${stamp}`), { size },
  );

  it('drops the oldest files unpacked earlier when they add up, never the latest', async () => {
    const other = Object.assign(new Directory({ uri: 'file:///cache/bulwark-exports/' } as never, 'preview-a0-1'), { size: 900 * MB });
    fsState.listings.set('file:///cache/bulwark-exports/', [unpacked('a1-1', 10 * MB), other, unpacked('a3-1', 200 * MB), unpacked('a2-1', 100 * MB)]);
    fsState.deleted.length = 0;
    await writePreviewPieces('a.pdf', 'application/pdf', async (write) => write(new Uint8Array(1)));
    expect(fsState.deleted.sort()).toEqual(['a1-1', 'a2-1'].map((stamp) => `file:///cache/bulwark-exports/preview-unpacked-${stamp}/`));

    fsState.listings.set('file:///cache/bulwark-exports/', [unpacked('a3-1', 400 * MB)]);
    fsState.deleted.length = 0;
    await writePreviewPieces('a.pdf', 'application/pdf', async (write) => write(new Uint8Array(1)));
    expect(fsState.deleted).toEqual([]);
    fsState.listings.clear();
  });
});

describe('downloadAttachment (save a copy)', () => {
  beforeEach(() => {
    platform.OS = 'android';
    fsState.saved.length = 0;
    fsState.deleted.length = 0;
    fsState.picker.cancel = false;
    fsState.picker.asked.length = 0;
    vi.mocked(File.downloadFileAsync).mockClear();
    vi.mocked(IntentLauncher.startActivityAsync).mockClear().mockResolvedValue({ resultCode: -1 });
    vi.mocked(Sharing.shareAsync).mockClear();
  });

  it('saves into the folder picked on Android instead of opening the share sheet (#207)', async () => {
    await downloadAttachment('blob-5', 'report.pdf', 'application/pdf');

    expect(Sharing.shareAsync).not.toHaveBeenCalled();
    expect(IntentLauncher.startActivityAsync).not.toHaveBeenCalled();
    expect(fsState.saved).toEqual([{ folder: 'content://tree/Download/', name: 'report.pdf', mimeType: 'application/pdf', from: expect.stringMatching(/^file:.*\/report\.pdf$/) }]);
    // The download it copied from is gone.
    expect(fsState.deleted).toEqual([tempDir]);

    await downloadAttachment('blob-6', 'other.pdf', 'application/pdf');
    expect(fsState.picker.asked).toEqual([undefined, 'content://tree/Download/']);
  });

  it('leaves no file in the folder picked when the copy fails', async () => {
    copyToDocument.mockRejectedValueOnce(new Error('No space left on device'));
    await expect(downloadAttachment('blob-9', 'report.pdf', 'application/pdf')).rejects.toThrow('No space left on device');
    expect(fsState.saved).toEqual([]);
  });

  it('downloads nothing when the folder picker is cancelled', async () => {
    fsState.picker.cancel = true;
    await downloadAttachment('blob-7', 'report.pdf', 'application/pdf');

    expect(File.downloadFileAsync).not.toHaveBeenCalled();
    expect(fsState.saved).toEqual([]);
    expect(Sharing.shareAsync).not.toHaveBeenCalled();
  });

  it('offers the share sheet on iOS, where Save to Files keeps it', async () => {
    platform.OS = 'ios';
    await downloadAttachment('blob-8', 'report.pdf', 'application/pdf');

    expect(fsState.picker.asked).toEqual([]);
    expect(fsState.saved).toEqual([]);
    expect(Sharing.shareAsync).toHaveBeenCalledWith(tempFile('report.pdf'), {
      mimeType: 'application/pdf',
      dialogTitle: 'report.pdf',
    });
    // The app keeps no copy of its own.
    expect(fsState.deleted).toEqual([tempDir]);
  });
});

describe('cachePreviewFile (in-app preview)', () => {
  beforeEach(() => {
    fsState.deleted.length = 0;
    vi.mocked(File.downloadFileAsync).mockClear();
    vi.mocked(getDownloadUrl).mockClear();
  });

  it('downloads into a folder of its own, keeping the real name and the owning account', async () => {
    const file = await cachePreviewFile('blob-p', 'report.pdf', 'application/pdf', 'acct-2');

    expect(getDownloadUrl).toHaveBeenCalledWith('blob-p', 'report.pdf', 'application/pdf', 'acct-2');
    expect(file.uri).toMatch(/^file:\/\/\/cache\/bulwark-exports\/preview-[^/]+\/report\.pdf$/);
    expect(File.downloadFileAsync).toHaveBeenCalledWith(
      'https://mail.example.com/blob-p/report.pdf',
      file,
      { headers: { Authorization: 'Bearer token' }, idempotent: true },
    );
  });

  it('never reuses a path, so two files with one name do not share an image cache entry', async () => {
    const a = await cachePreviewFile('blob-a', 'photo.jpg', 'image/jpeg');
    const b = await cachePreviewFile('blob-b', 'photo.jpg', 'image/jpeg');

    expect(a.name).toBe('photo.jpg');
    expect(b.name).toBe('photo.jpg');
    expect(a.uri).not.toBe(b.uri);
  });

  it('makes the name safe for the file system', async () => {
    const file = await cachePreviewFile('blob-n', 'a:b?.txt', 'text/plain');
    expect(file.name).toBe('a_b_.txt');
  });

  it('shortens a long name to the bytes a file system takes, and keeps its extension', async () => {
    const file = await cachePreviewFile('blob-l', `${'报告'.repeat(90)}.docx`, 'application/octet-stream');
    expect(new TextEncoder().encode(file.name).length).toBeLessThanOrEqual(255);
    expect(file.name).toMatch(/^报告.*\.docx$/);
  });

  it('drops direction-override characters, so the real extension is the one the file gets shown with', async () => {
    const rlo = String.fromCharCode(0x202e);
    const file = await cachePreviewFile('blob-b', `report${rlo}fdp.exe`, 'application/octet-stream');
    expect(file.name).toBe('reportfdp.exe');
  });

  it('removes its folder and rethrows when the download fails', async () => {
    vi.mocked(File.downloadFileAsync).mockRejectedValueOnce(new Error('Download failed: 404'));

    await expect(cachePreviewFile('blob-x', 'gone.txt', 'text/plain')).rejects.toThrow('404');
    expect(fsState.deleted).toHaveLength(1);
    expect(fsState.deleted[0]).toMatch(/\/bulwark-exports\/preview-[^/]+\/$/);
  });
});

describe('writePreviewFile (parts unpacked on the device)', () => {
  it('writes into a folder of its own, so two parts with one name get different paths', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const a = writePreviewFile(bytes, 'image001.png', 'image/png');
    const b = writePreviewFile(bytes, 'image001.png', 'image/png');

    expect(a.name).toBe('image001.png');
    expect(a.uri).toMatch(/^file:\/\/\/cache\/bulwark-exports\/preview-[^/]+\/image001\.png$/);
    expect(a.uri).not.toBe(b.uri);
  });

  it('is removed with its folder like a downloaded preview', () => {
    fsState.deleted.length = 0;
    const file = writePreviewFile(new Uint8Array([1]), 'notes.txt', 'text/plain');
    discardPreviewFile(file);

    expect(fsState.deleted).toEqual([file.uri.replace(/notes\.txt$/, '')]);
  });
});

describe('discardPreviewFile', () => {
  beforeEach(() => {
    fsState.deleted.length = 0;
  });

  it('deletes the preview file together with its folder', async () => {
    const file = await cachePreviewFile('blob-d', 'notes.txt', 'text/plain');
    discardPreviewFile(file);

    expect(fsState.deleted).toEqual([file.uri.replace(/notes\.txt$/, '')]);
  });

  it('only deletes the file itself outside a preview folder', () => {
    const exports = new Directory({ uri: 'file:///cache/' } as never, 'bulwark-exports');
    const file = new File(exports as never, 'shared.zip');
    discardPreviewFile(file);

    expect(fsState.deleted).toEqual(['file:///cache/bulwark-exports/shared.zip']);
  });
});

describe('saveLocalFileCopy (Download from a preview)', () => {
  beforeEach(() => {
    platform.OS = 'ios';
    fsState.copies.length = 0;
    fsState.saved.length = 0;
    fsState.picker.cancel = false;
    vi.mocked(File.downloadFileAsync).mockClear();
    vi.mocked(IntentLauncher.startActivityAsync).mockClear();
    vi.mocked(Sharing.shareAsync).mockClear();
  });

  it('saves the previewed file into the folder picked on Android, without downloading again (#207)', async () => {
    platform.OS = 'android';
    const preview = await cachePreviewFile('blob-s', 'report.pdf', 'application/pdf');
    vi.mocked(File.downloadFileAsync).mockClear();

    await saveLocalFileCopy(preview, 'application/pdf');

    expect(File.downloadFileAsync).not.toHaveBeenCalled();
    expect(Sharing.shareAsync).not.toHaveBeenCalled();
    expect(fsState.saved).toEqual([{ folder: 'content://tree/Download/', name: 'report.pdf', mimeType: 'application/pdf', from: expect.stringMatching(/^file:.*\/report\.pdf$/) }]);
  });

  it('offers a temporary copy in the share sheet on iOS without downloading again', async () => {
    const preview = await cachePreviewFile('blob-s', 'report.pdf', 'application/pdf');
    vi.mocked(File.downloadFileAsync).mockClear();
    fsState.deleted.length = 0;

    await saveLocalFileCopy(preview, 'application/pdf');

    const [[from, copy]] = fsState.copies;
    expect(from).toBe(preview.uri);
    expect(copy).toMatch(/^file:\/\/\/cache\/bulwark-exports\/preview-[^/]+\/report\.pdf$/);
    expect(File.downloadFileAsync).not.toHaveBeenCalled();
    expect(IntentLauncher.startActivityAsync).not.toHaveBeenCalled();
    expect(Sharing.shareAsync).toHaveBeenCalledWith(copy, {
      mimeType: 'application/pdf',
      dialogTitle: 'report.pdf',
    });
    // Only the copy goes: the preview still shows its own file.
    expect(fsState.deleted).toEqual([copy.replace(/report\.pdf$/, '')]);
  });
});

describe('shareLocalFile', () => {
  beforeEach(() => {
    platform.OS = 'ios';
    fsState.deleted.length = 0;
    vi.mocked(Sharing.shareAsync).mockClear();
  });

  it('removes the file after sharing by default', async () => {
    const file = new File({ uri: 'file:///cache/bulwark-exports/' } as never, 'bundle.zip');
    await shareLocalFile(file, 'application/zip');

    expect(Sharing.shareAsync).toHaveBeenCalledTimes(1);
    expect(fsState.deleted).toEqual([file.uri]);
  });

  it('keeps the file an open preview still shows', async () => {
    const file = new File({ uri: 'file:///cache/bulwark-exports/preview-1/' } as never, 'photo.jpg');
    await shareLocalFile(file, 'image/jpeg', 'photo.jpg', { forceSheet: true, keep: true });

    expect(Sharing.shareAsync).toHaveBeenCalledTimes(1);
    expect(fsState.deleted).toEqual([]);
  });
});

describe('an app package from a mail', () => {
  const APK = 'application/vnd.android.package-archive';

  beforeEach(() => {
    platform.OS = 'android';
    alert.answer = 'Cancel';
    alert.calls.length = 0;
    fsState.deleted.length = 0;
    fsState.copies.length = 0;
    vi.mocked(File.downloadFileAsync).mockClear();
    vi.mocked(IntentLauncher.startActivityAsync).mockClear().mockResolvedValue({ resultCode: -1 });
    vi.mocked(Sharing.shareAsync).mockClear();
  });

  it('opens "invoice.pdf" as a PDF, whatever type the sender declared', async () => {
    await shareAttachment('blob-a', 'invoice.pdf', APK);
    expect(alert.calls).toEqual([]);
    expect(IntentLauncher.startActivityAsync).toHaveBeenCalledWith(VIEW, expect.objectContaining({ type: 'application/pdf' }));
  });

  it('asks before an .apk goes to another app, and does nothing when the user cancels', async () => {
    await shareAttachment('blob-b', 'tool.apk', 'application/octet-stream');
    expect(alert.calls).toHaveLength(1);
    expect(alert.calls[0].title).toBe('App package from a mail');
    expect(alert.calls[0].message).toContain('tool.apk');
    expect(File.downloadFileAsync).not.toHaveBeenCalled();
    expect(IntentLauncher.startActivityAsync).not.toHaveBeenCalled();
    expect(Sharing.shareAsync).not.toHaveBeenCalled();
  });

  it('hands the .apk over once the user continues', async () => {
    alert.answer = 'Continue';
    await shareAttachment('blob-c', 'tool.apk', APK);
    expect(alert.calls).toHaveLength(1);
    expect(IntentLauncher.startActivityAsync).toHaveBeenCalledWith(VIEW, expect.objectContaining({ type: APK }));
  });

  it('asks on every way out: save, save from a preview, and a file of a preview', async () => {
    await downloadAttachment('blob-d', 'tool.apk', APK);
    const file = new File({ uri: 'file:///cache/bulwark-exports/' } as never, 'tool.apk');
    await saveLocalFileCopy(file, APK);
    await shareLocalFile(file, APK);
    expect(alert.calls).toHaveLength(3);
    expect(File.downloadFileAsync).not.toHaveBeenCalled();
    expect(fsState.copies).toEqual([]);
    expect(Sharing.shareAsync).not.toHaveBeenCalled();
    expect(IntentLauncher.startActivityAsync).not.toHaveBeenCalled();
    // The refused temp file goes at once.
    expect(fsState.deleted).toEqual([file.uri]);
  });

  it('does not ask on iOS, which can\'t install it', async () => {
    platform.OS = 'ios';
    await shareAttachment('blob-e', 'tool.apk', APK);
    expect(alert.calls).toEqual([]);
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(1);
  });

  it('does not ask in the Play build, which can\'t install packages, and still goes by the name', async () => {
    nativeModules.BulwarkBuild = { distribution: 'play' };
    vi.resetModules();
    try {
      const mod = await import('../email-export');
      const launcher = await import('expo-intent-launcher');
      await mod.shareAttachment('blob-f', 'tool.apk', APK);
      await mod.shareAttachment('blob-g', 'invoice.pdf', APK);
      expect(alert.calls).toEqual([]);
      expect(vi.mocked(launcher.startActivityAsync).mock.calls.map(([, params]) => params?.type))
        .toEqual([APK, 'application/pdf']);
    } finally {
      delete nativeModules.BulwarkBuild;
      vi.resetModules();
    }
  });
});

// Last: it reloads the module to get a process that has not swept yet.
describe('sweepStaleExportFiles', () => {
  it('clears stale files, and preview folders once they are empty', async () => {
    vi.resetModules();
    const fsMod = await import('expo-file-system');
    const { sweepStaleExportFiles } = await import('../email-export');
    fsState.deleted.length = 0;
    fsState.listings.clear();

    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const root = new fsMod.Directory({ uri: 'file:///cache/' } as never, 'bulwark-exports');
    const aged = (dir: { uri: string }, name: string, age: number) => {
      const f = new fsMod.File(dir as never, name);
      (f as unknown as { modificationTime: number }).modificationTime = now - age;
      return f;
    };
    const oldExport = aged(root, 'old.pdf', 2 * day);
    const newExport = aged(root, 'new.pdf', 60_000);
    const handedOff = new fsMod.Directory(root as never, 'preview-a');
    const open = new fsMod.Directory(root as never, 'preview-b');
    const other = new fsMod.Directory(root as never, 'keep-me');
    fsState.listings.set(root.uri, [oldExport, newExport, handedOff, open, other]);
    fsState.listings.set(handedOff.uri, [aged(handedOff, 'photo.jpg', 2 * day)]);
    fsState.listings.set(open.uri, [aged(open, 'notes.txt', 60_000)]);
    fsState.listings.set(other.uri, [aged(other, 'x.bin', 2 * day)]);

    await sweepStaleExportFiles();

    expect(fsState.deleted).toEqual([
      oldExport.uri,
      `${handedOff.uri}photo.jpg`,
      handedOff.uri,
    ]);
  });

  it('removes the upload copies an earlier run left in the cache', async () => {
    vi.resetModules();
    const fsMod = await import('expo-file-system');
    const { sweepStaleExportFiles } = await import('../email-export');
    fsState.deleted.length = 0;
    fsState.listings.clear();
    const cache = { uri: 'file:///cache/' };
    fsState.listings.set(cache.uri, ['upload-old-1', 'upload-current-2', 'image-cache.png']
      .map((name) => new fsMod.File(cache as never, name)));

    await sweepStaleExportFiles();

    expect(fsState.deleted).toEqual(['file:///cache/upload-old-1']);
  });

  it('removes files left in the documents folder on iOS, and keeps the folders there', async () => {
    vi.resetModules();
    platform.OS = 'ios';
    const fsMod = await import('expo-file-system');
    const { sweepStaleExportFiles } = await import('../email-export');
    fsState.deleted.length = 0;
    fsState.listings.clear();
    const documents = { uri: 'file:///documents/' };
    fsState.listings.set(documents.uri, [
      new fsMod.File(documents as never, 'report.pdf'),
      new fsMod.Directory(documents as never, 'offline-attachments'),
    ]);

    await sweepStaleExportFiles();

    expect(fsState.deleted).toEqual(['file:///documents/report.pdf']);
  });
});
