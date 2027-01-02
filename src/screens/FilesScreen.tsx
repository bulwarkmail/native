import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Image,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  TouchableWithoutFeedback,
  View,
  useWindowDimensions,
} from 'react-native';
import {
  ChevronLeft, FileText, Folder, FolderPlus, FileImage, FileVideo,
  FileAudio, FileArchive, FileSpreadsheet, FileCode2, LayoutGrid,
  MoreVertical, Trash2, Upload, X, Download, Search,
  ArrowUpDown, FolderInput, Copy, Check, Eye, ExternalLink, FileSymlink, Star,
  FolderOpen, Plus, type AppIcon,
  TrashX, Restore,
  History,
  CursorText, Share, ArrowDownWideNarrow, ArrowUpNarrowWide, LayoutList,
} from '../components/icons';
import ActionListSheet, { type ActionListItem } from '../components/contacts/ActionListSheet';
import { useFocusEffect } from '@react-navigation/native';
import { File } from 'expo-file-system';

// expo-document-picker is loaded lazily on first upload. Its native module
// is registered at app launch via Expo autolinking; on builds that predate
// the dep being added, requiring it at import time crashes the whole bundle
// with "Cannot find native module 'ExpoDocumentPicker'". Deferring the
// require keeps every other Files tab feature working until the user
// rebuilds the native shell.
type DocumentPickerModule = typeof import('expo-document-picker');
let documentPickerModule: DocumentPickerModule | null = null;
function loadDocumentPicker(): DocumentPickerModule | null {
  if (documentPickerModule) return documentPickerModule;
  try {
    documentPickerModule = require('expo-document-picker') as DocumentPickerModule;
    return documentPickerModule;
  } catch {
    return null;
  }
}

import {
  copyFileTree, createFolder, deleteFileNodes, getAllFileNodesAcrossAccounts,
  getFileNameRules, getFileNodeDownloadUrl, getMaxSizeUpload, isFolder,
  isSymlink, listFolder, moveFileNode, renameFileNode, supportsSharing, uploadFileBatch,
} from '../api/files';
import {
  TrashUnavailableError, emptyTrash, moveToTrash, purgeFromTrash, restoreFromTrash, undoMoveToTrash,
  type TrashMoveResult,
} from '../api/files-trash';
import {
  TRASH_FOLDER_NAME, takesTrashName, trashOriginPath, trashPlaces, trashedItems, withoutTrash, type TrashedItem,
} from '../lib/files-trash';
import { toast } from '../stores/toast-store';
import { jmapClient, SessionSupersededError } from '../api/jmap-client';
import { downloadAttachment, shareAttachment, shareBytes } from '../lib/email-export';
import { assertCanDownload } from '../lib/download-guard';
import { loginMovedFrom } from '../lib/compose-login';
import { zipFiles } from '../lib/files-zip';
import { getUniqueName } from '../lib/filenode-name';
import { composedName, fileNameProblem, type FileNameProblem } from '../lib/file-name-rules';
import { failedItem, fileErrorMessage } from '../lib/file-errors';
import { filesGridLayout } from '../lib/files-grid';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { formatListDate } from '../lib/date-format';
import { useLayout, useSheetInsets } from '../lib/use-layout';
import { useSheetBottomInset } from '../lib/sheet-bottom-inset';
import { canDockFilePreview, filesListWidth, filesTitleOnOwnRow } from '../lib/files-split';
import { radioOptionA11y } from '../components/radio-a11y';
import { useBackWhileFocused } from '../lib/use-back-while-focused';
import { filesBackStep } from '../lib/files-back';
import { pruneFileSelection } from '../lib/files-selection';
import { driveChange, type DriveScope } from '../lib/files-drive';
import { fileNodeAccess, mayCreateIn, type FileNodeAccess } from '../lib/files-access';
import type { FileNode } from '../api/types';
import { spacing, radius, typography, componentSizes, type ThemePalette } from '../theme/tokens';
import { useColors } from '../theme/colors';
import {
  useSettingsStore, type FilesViewMode, type FilesSortKey, type FilesSortDir,
} from '../stores/settings-store';
import { useAuthStore } from '../stores/auth-store';
import { useLocaleStore, type TranslateFn } from '../stores/locale-store';
import Dialog from '../components/Dialog';
import ShareSheet from '../components/files/ShareSheet';
import { FilePreviewModal, canPreviewInApp } from '../components/files/FilePreviewModal';
import { previewNeighbours } from '../lib/files-preview-neighbours';
import { UploadConflictDialog, type UploadConflictQuestion } from '../components/files/UploadConflictDialog';
import { uploadChoices, type ConflictAnswer } from '../lib/files-upload-conflicts';
import {
  RECENT_FILES_SHOWN, folderPathOf, nodePlace, resolveFolderPath, type FolderStep,
} from '../lib/files-places';
import { NO_FILES_PLACES, useFilesPlacesStore } from '../stores/files-places-store';
import { usePendingFilesLink, type FilesLink } from '../navigation/pending-files-link';
import { MODAL_ORIENTATIONS } from '../lib/modal-orientations';
import { createAfterDismissQueue } from '../lib/after-modal-dismiss';
import { OrgAnnouncementBanner } from '../components/OrgAnnouncementBanner';
import { OfflineBanner } from '../components/OfflineBanner';
import { friendlyLoadError } from '../lib/friendly-error';
import { useNetworkStore } from '../stores/network-store';
import { onStateChangeType } from '../lib/state-change-bus';
import { useHeaderBesideWindowControls } from '../lib/window-controls';

// A file row carries the display name alongside the rest of the node.
interface FileRow extends FileNode {
  displayName: string;
  /** Set for a row of the trash: when it was deleted and where from. */
  trash?: TrashedItem;
}

type Translate = TranslateFn;

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];

function fileExt(name: string): string {
  return name.split('.').pop()?.toLowerCase() ?? '';
}

function isImageName(name: string): boolean {
  return IMAGE_EXTS.includes(fileExt(name));
}

function pickFileIcon(name: string) {
  const ext = fileExt(name);
  if ([...IMAGE_EXTS, 'svg'].includes(ext)) return FileImage;
  if (['mp4', 'mov', 'webm', 'avi', 'mkv'].includes(ext)) return FileVideo;
  if (['mp3', 'wav', 'flac', 'm4a', 'ogg', 'opus'].includes(ext)) return FileAudio;
  if (['zip', 'rar', 'tar', 'gz', '7z', 'bz2'].includes(ext)) return FileArchive;
  if (['xlsx', 'xls', 'csv', 'numbers'].includes(ext)) return FileSpreadsheet;
  if (['ts', 'tsx', 'js', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'json', 'xml', 'yaml', 'yml', 'sh'].includes(ext)) return FileCode2;
  return FileText;
}

function fileIconColor(name: string, c: ThemePalette): string {
  const ext = fileExt(name);
  if ([...IMAGE_EXTS, 'svg'].includes(ext)) return c.calendar.green;
  if (['mp4', 'mov', 'webm', 'avi', 'mkv'].includes(ext)) return c.calendar.purple;
  if (['mp3', 'wav', 'flac', 'm4a', 'ogg', 'opus'].includes(ext)) return c.calendar.pink;
  if (['zip', 'rar', 'tar', 'gz', '7z', 'bz2'].includes(ext)) return c.calendar.orange;
  if (['xlsx', 'xls', 'csv', 'numbers'].includes(ext)) return c.calendar.teal;
  if (['pdf'].includes(ext)) return c.error;
  if (['ts', 'tsx', 'js', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'json', 'xml', 'yaml', 'yml', 'sh'].includes(ext)) return c.calendar.indigo;
  return c.textMuted;
}

export function formatFileSize(bytes?: number): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Formats a file's modified time like the mail list does: in the app's
 * language and with the 12/24 h and date settings, instead of the device
 * defaults ("10:47 PM" next to 24 h times everywhere else).
 */
function useFormatModified(): (iso?: string) => string {
  const dateFormat = useSettingsStore((s) => s.dateFormat);
  const dateLocale = useSettingsStore((s) => s.dateLocale);
  const timeFormat = useSettingsStore((s) => s.timeFormat);
  const locale = useLocaleStore((s) => s.locale);
  const t = useLocaleStore((s) => s.t);
  return React.useCallback(
    (iso?: string) => (iso ? formatListDate(iso, { dateFormat, dateLocale, timeFormat, locale, t }) : ''),
    [dateFormat, dateLocale, timeFormat, locale, t],
  );
}

// Last-modified with the creation time as fallback (webmail file-store
// `lastModified: node.modified || node.created`).
function modifiedOf(node: FileNode): string | undefined {
  return node.modified || node.created;
}

// The date a row shows and sorts by: in the trash, when it was deleted
// (like the webmail's trash).
function rowDateOf(row: FileRow): string | undefined {
  if (row.trash) return row.trash.deletedAt != null ? new Date(row.trash.deletedAt).toISOString() : undefined;
  return modifiedOf(row);
}

function fileNameProblemText(problem: FileNameProblem, t: Translate): string {
  switch (problem.kind) {
    case 'chars':
      return t('files.name_forbidden_chars', 'The server does not allow these characters in names: {chars}', {
        chars: problem.chars,
      });
    case 'control':
      return t('files.name_control_chars', 'Names cannot contain control characters.');
    case 'tooLong':
      return t('files.name_too_long', 'This name is too long for the server.');
    case 'reserved':
      return t('files.name_reserved', 'This name is reserved on the server.');
  }
}

// Why ".Trash" can't go to the root (see takesTrashName).
function trashNameText(t: Translate): string {
  return t('files.name_trash', '".Trash" is the name of the trash folder at the top of your files. Choose another name.');
}

// The files an upload could not store, the first three by name, and what the
// server said about the first one.
function uploadFailureDetail(failed: Array<{ name: string; error: unknown }>, t: Translate): string {
  const names = failed.slice(0, 3).map((f) => f.name).join(', ') + (failed.length > 3 ? ', …' : '');
  return `${names}: ${fileErrorMessage(failed[0].error, t)}`;
}

// Authenticated thumbnail URL/headers for image nodes. The download endpoint
// needs the bearer/basic header; RN's Image passes `headers` through.
function thumbnailSource(node: FileNode): { uri: string; headers: Record<string, string> } | null {
  if (!node.blobId || !isImageName(node.name)) return null;
  try {
    return {
      uri: getFileNodeDownloadUrl(node),
      headers: { Authorization: jmapClient.authHeader },
    };
  } catch {
    return null;
  }
}

interface UploadProgress {
  current: number;
  total: number;
  name: string;
  percent: number; // 0..1
}

export default function FilesScreen() {
  const besideControls = useHeaderBesideWindowControls();
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const formatModified = useFormatModified();
  // Clear of the status bar (the header used a fixed 60 px top padding); the
  // whole screen keeps clear of the side insets in landscape.
  const insets = useSafeAreaInsets();
  const headerInsets = { paddingTop: insets.top + spacing.sm, paddingHorizontal: spacing.md };
  // The header's width: next to the docked preview the folder name moves
  // under the buttons when they leave it too little room.
  const [headerWidth, setHeaderWidth] = useState(0);

  // Folder navigation stack. Hierarchy is real parentId nesting (#379) — each
  // entry is the folder's node id (namespaced "accountId:nodeId" inside a
  // shared-with-me subtree) plus its name for the breadcrumb.
  const [path, setPath] = useState<{ id: string; name: string }[]>([]);
  const [allNodes, setAllNodes] = useState<FileNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  // A name the upload would take is there already: Replace, Keep both or Skip.
  const [conflictQuestion, setConflictQuestion] = useState<UploadConflictQuestion | null>(null);
  const conflictQuestionRef = useRef(conflictQuestion);
  conflictQuestionRef.current = conflictQuestion;
  const uploadAbortRef = useRef<AbortController | null>(null);
  const [batchBusy, setBatchBusy] = useState<string | null>(null);

  // The trash (lib/files-trash) is a place of its own, entered from the root.
  const [inTrash, setInTrash] = useState(false);
  // `noTrash`: the rows were meant for the trash, which could not be made.
  const [confirmDelete, setConfirmDelete] = useState<{ rows: FileRow[]; noTrash?: boolean } | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renameTarget, setRenameTarget] = useState<FileRow | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [actionsTarget, setActionsTarget] = useState<FileRow | null>(null);
  // The menu of a starred folder or a recent file.
  const [placeMenu, setPlaceMenu] = useState<PlaceMenu | null>(null);
  // Width inside the side insets, for the list next to a docked preview.
  const [contentWidth, setContentWidth] = useState(0);
  const [shareTarget, setShareTarget] = useState<FileRow | null>(null);
  const [moveTarget, setMoveTarget] = useState<FileRow | null>(null);
  const [previewTarget, setPreviewTarget] = useState<FileRow | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortSheetOpen, setSortSheetOpen] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [selectionMenuOpen, setSelectionMenuOpen] = useState(false);

  const showIcons = useSettingsStore((s) => s.filesShowIcons);
  const coloredIcons = useSettingsStore((s) => s.filesColoredIcons);
  const showThumbnails = useSettingsStore((s) => s.filesShowThumbnails);
  const showHiddenFiles = useSettingsStore((s) => s.filesShowHiddenFiles);
  const sortKey = useSettingsStore((s) => s.filesDefaultSortKey);
  const sortDir = useSettingsStore((s) => s.filesDefaultSortDir);
  const defaultViewMode = useSettingsStore((s) => s.filesDefaultViewMode);
  const setSetting = useSettingsStore((s) => s.updateSetting);
  const activeAccountId = useAuthStore((s) => s.activeAccountId);
  const session = useAuthStore((s) => s.session);
  // Starred folders and recent files of the signed-in account (webmail
  // file-store favorites / recentFiles).
  const places = useFilesPlacesStore((s) => (activeAccountId ? s.places[activeAccountId] : undefined)) ?? NO_FILES_PLACES;

  const [viewOverride, setViewOverride] = useState<FilesViewMode | null>(null);
  const viewMode: FilesViewMode = viewOverride ?? defaultViewMode;
  const { isSplit } = useLayout();
  // The grid's columns follow its measured width (rotation, tablet panes).
  const { width: windowWidth } = useWindowDimensions();
  const [gridWidth, setGridWidth] = React.useState(0);
  const grid = filesGridLayout(gridWidth || windowWidth);

  const uploading = uploadProgress != null;
  const selectionMode = selection.size > 0;
  const currentParentId = path.length === 0 ? null : path[path.length - 1].id;
  // The webmail's `/.Trash` and everything in it stay out of every listing
  // but the trash's own, hidden files shown or not.
  const driveNodes = useMemo(() => withoutTrash(allNodes), [allNodes]);
  const trashItems = useMemo(() => trashedItems(allNodes), [allNodes]);
  // Looked up by every row of the trash; worked out once per listing.
  const trashPlacesNow = useMemo(() => trashPlaces(allNodes), [allNodes]);
  // Inside a folder another account shared with us, new folders and uploads
  // go to that account, and only where its rights allow them. Nothing is
  // added to the trash other than by deleting.
  const canCreateHere = !inTrash && mayCreateIn(currentParentId, driveNodes);
  const rootLabel = t('files.my_files', 'My files');
  const trashLabel = t('files.trash', 'Trash');
  const headerName = inTrash ? trashLabel : path.length === 0 ? rootLabel : path[path.length - 1].name;
  const sharingEnabled = supportsSharing();

  // Only the latest read is shown: one started before an account switch or a
  // write may finish after the next one.
  const loadSeqRef = useRef(0);
  // Whether the drive on screen has been read. Until then there is nothing a
  // quiet read could keep, so it shows its spinner and its error.
  const driveReadRef = useRef(false);
  const loadFiles = useCallback(
    async (requested: 'initial' | 'refresh' | 'quiet' = 'initial') => {
      const mode = requested === 'quiet' && !driveReadRef.current ? 'initial' : requested;
      const seq = ++loadSeqRef.current;
      const account = useAuthStore.getState().activeAccountId;
      if (mode === 'refresh') setRefreshing(true);
      else if (mode === 'initial') setLoading(true);
      if (mode !== 'quiet') setError(null);
      try {
        // One fetch across all accessible accounts: own files plus nodes other
        // principals shared with us (tagged isShared, ids namespaced).
        const nodes = await getAllFileNodesAcrossAccounts();
        if (seq === loadSeqRef.current) {
          driveReadRef.current = true;
          setError(null);
          setAllNodes(nodes);
          // Recent files that are gone or in the trash drop off.
          if (account && account === useAuthStore.getState().activeAccountId) {
            useFilesPlacesStore.getState().pruneRecentFiles(account, new Set(withoutTrash(nodes).map((n) => n.id)));
          }
        }
      } catch (e) {
        // A quiet read keeps what is on screen.
        if (mode !== 'quiet' && seq === loadSeqRef.current) {
          setError(friendlyLoadError(
            e,
            { online: useNetworkStore.getState().online, fallback: t('files.download_error', 'Failed to load files') },
            t,
          ));
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [t],
  );
  const loadFilesRef = useRef(loadFiles);
  loadFilesRef.current = loadFiles;

  // Refresh quietly when FileNode changes arrive over the live push stream,
  // preserving the current folder path and selection (#2087).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = onStateChangeType('FileNode', () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (useAuthStore.getState().activeAccountId) {
          void loadFilesRef.current('quiet');
        }
      }, 250);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Load on mount and reset the whole drive whenever the active account, or
  // the server behind it, changes: the node cache, folder stack and
  // selection all belong to the previous one (webmail 1.9.0 "reset the
  // account-scoped Files drive"). The same address can front another server
  // (another port, or Stalwart reinstalled there), which the account id does
  // not tell. Every new session reads the drive again.
  const driveRef = useRef<DriveScope | undefined>(undefined);
  const undoToastRef = useRef<string | null>(null);
  useEffect(() => {
    const { action, scope } = driveChange(driveRef.current, activeAccountId, session);
    driveRef.current = scope;
    if (action === 'keep') return;
    if (action === 'reset') {
      uploadAbortRef.current?.abort();
      // The last delete's Undo belongs to the previous drive.
      if (undoToastRef.current) toast.dismiss(undoToastRef.current);
      undoToastRef.current = null;
      driveReadRef.current = false;
      setAllNodes([]);
      setPath([]);
      setInTrash(false);
      setSelection(new Set());
      setActionsTarget(null);
      setShareTarget(null);
      setMoveTarget(null);
      // Confirming would act in the drive signed in now.
      setConfirmDelete(null);
      setConfirmEmptyTrash(false);
      setRenameTarget(null);
      setRenameValue('');
      setNewFolderOpen(false);
      setNewFolderName('');
      setPlaceMenu(null);
      conflictQuestionRef.current?.answer(null);
      setPreviewTarget(null);
      setSearchQuery('');
    }
    // Signed out: nothing to read.
    if (action !== 'load' && !activeAccountId) return;
    void loadFiles(action === 'reload' ? 'refresh' : 'initial');
  }, [activeAccountId, session, loadFiles]);

  // Node ids repeat across logins. The client serves the next account a
  // moment before the drive on screen is reset, so a write checks that it
  // still reaches the drive it was asked for in.
  const refuseOtherLogin = useCallback((owner = driveRef.current?.account) => {
    if (!loginMovedFrom(owner)) return false;
    Alert.alert(t('email_composer.login_switched_title', 'Account switched'));
    return true;
  }, [t]);

  // Read the drive again when the tab comes back into view or the app to the
  // foreground: another device may have restored, moved or emptied what the
  // rows on screen show. The first focus is the mount, which reads already.
  const focusedRef = useRef(false);
  const seenFocusRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;
      if (seenFocusRef.current && driveRef.current?.account) void loadFilesRef.current('quiet');
      seenFocusRef.current = true;
      return () => {
        focusedRef.current = false;
      };
    }, []),
  );
  useEffect(() => {
    let last = AppState.currentState;
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active' && last !== 'active' && focusedRef.current && driveRef.current?.account) {
        void loadFilesRef.current('quiet');
      }
      last = next;
    });
    return () => subscription.remove();
  }, []);

  // If we navigated into a folder that no longer exists (deleted, moved to
  // the trash on another device, or its share was revoked), cut the stack
  // back to the deepest ancestor that does.
  useEffect(() => {
    if (allNodes.length === 0) return;
    setPath((prev) => {
      const byId = new Map(driveNodes.map((n) => [n.id, n]));
      let cut = prev.length;
      for (let i = 0; i < prev.length; i++) {
        const node = byId.get(prev[i].id);
        if (!node || !isFolder(node)) {
          cut = i;
          break;
        }
      }
      return cut === prev.length ? prev : prev.slice(0, cut);
    });
  }, [allNodes, driveNodes]);

  // Root: our own top-level nodes, plus the roots of every shared-with-me
  // subtree; Stalwart 1.0's placeholder folders above them are left out.
  const folderNodes = useMemo(() => listFolder(driveNodes, currentParentId), [driveNodes, currentParentId]);

  const visibleFiles = useMemo<FileRow[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const source: FileRow[] = inTrash
      ? trashItems.map((item) => ({ ...item.node, displayName: item.node.name, trash: item }))
      : folderNodes.map((n) => ({ ...n, displayName: n.name }));
    const rows = source
      .filter((r) => showHiddenFiles || !r.displayName.startsWith('.'))
      .filter((r) => !q || r.displayName.toLowerCase().includes(q));
    const dir = sortDir === 'desc' ? -1 : 1;
    return rows.sort((a, b) => {
      // Own content first, shared-with-me entries after (root only).
      const aShared = a.isShared ? 1 : 0;
      const bShared = b.isShared ? 1 : 0;
      if (aShared !== bShared) return aShared - bShared;
      const aDir = isFolder(a) ? 0 : 1;
      const bDir = isFolder(b) ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      switch (sortKey) {
        case 'size':
          return ((a.size ?? 0) - (b.size ?? 0)) * dir;
        case 'modified': {
          const am = rowDateOf(a) ? new Date(rowDateOf(a)!).getTime() : 0;
          const bm = rowDateOf(b) ? new Date(rowDateOf(b)!).getTime() : 0;
          return (am - bm) * dir;
        }
        case 'name':
        default:
          return a.displayName.localeCompare(b.displayName) * dir;
      }
    });
  }, [inTrash, trashItems, folderNodes, searchQuery, showHiddenFiles, sortKey, sortDir]);

  React.useLayoutEffect(() => {
    if (!selection.size) return;
    const kept = pruneFileSelection(selection, visibleFiles);
    if (kept.size !== selection.size) setSelection(kept);
    if (!kept.size) setSelectionMenuOpen(false);
  }, [visibleFiles, selection]);

  const clearSelection = useCallback(() => setSelection(new Set()), []);

  // Shared-with-me rows stay out of multi-select: batch delete routes to our
  // own account and would fail (or worse, mismatch) on namespaced ids.
  const toggleSelect = useCallback((row: FileRow) => {
    if (row.isShared) return;
    setSelection((prev) => {
      const next = new Set(prev);
      if (next.has(row.id)) next.delete(row.id);
      else next.add(row.id);
      return next;
    });
  }, []);

  // Opened and downloaded files go to the top of Recent (webmail addRecentFile).
  const recordRecent = useCallback((row: FileRow) => {
    const account = useAuthStore.getState().activeAccountId;
    if (!account || row.trash) return;
    useFilesPlacesStore.getState().addRecentFile(account, row.displayName, row.id);
  }, []);

  // `/A/B` for a folder of the drive, `/` for the root; null when no listing
  // reaches it. Stars are kept by path, as in the webmail.
  const folderPathFor = useCallback((id: string | null): string | null => {
    if (id === null) return '/';
    const place = nodePlace(driveNodes, id);
    return place ? folderPathOf([...place.stack, { id: place.node.id, name: place.node.name }]) : null;
  }, [driveNodes]);

  const toggleStar = useCallback((row: FileRow) => {
    const account = useAuthStore.getState().activeAccountId;
    const folderPath = folderPathFor(row.id);
    if (!account || !folderPath || folderPath === '/') return;
    useFilesPlacesStore.getState().toggleFavorite(account, folderPath);
  }, [folderPathFor]);

  // Hand the file to another app: the viewer for its type on Android, the
  // share sheet otherwise.
  const openFileWith = useCallback(async (row: FileRow) => {
    if (!row.blobId) return;
    recordRecent(row);
    setBusyId(row.id);
    try {
      await shareAttachment(row.blobId, row.displayName, row.type, undefined, row.accountId);
    } catch (e) {
      Alert.alert(t('files.preview_error', 'Failed to load preview'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  }, [recordRecent, t]);

  // Every way into the preview: a tap, the row's actions, previous / next.
  const openPreview = useCallback((row: FileRow) => {
    setPreviewTarget(row);
    recordRecent(row);
  }, [recordRecent]);

  // Tap on a file: the in-app preview for the types it shows (lib/file-preview),
  // the other app for the rest.
  const openFile = useCallback((row: FileRow) => {
    if (canPreviewInApp(row)) openPreview(row);
    else void openFileWith(row);
  }, [openFileWith, openPreview]);

  const downloadFile = useCallback(async (row: FileRow) => {
    if (!row.blobId) return;
    setBusyId(row.id);
    try {
      await downloadAttachment(row.blobId, row.displayName, row.type, undefined, row.accountId);
      recordRecent(row);
    } catch (e) {
      Alert.alert(t('files.download_error', 'Failed to download'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  }, [recordRecent, t]);

  // Batch download: one selected file goes straight to the share sheet; more
  // than one (or any folder) is bundled into a zip that mirrors the folder
  // structure, then handed to the share sheet (webmail "Download (N)").
  const downloadSelection = useCallback(async (rows: FileRow[]) => {
    if (rows.length === 0) return;
    if (rows.length === 1 && !isFolder(rows[0]) && !isSymlink(rows[0])) {
      clearSelection();
      await downloadFile(rows[0]);
      return;
    }
    // Collect every file below the selection with its relative path.
    const children = new Map<string, FileNode[]>();
    for (const n of allNodes) {
      const key = n.parentId ?? '';
      if (!children.has(key)) children.set(key, []);
      children.get(key)!.push(n);
    }
    const entries: { node: FileNode; path: string }[] = [];
    const walk = (node: FileNode, prefix: string) => {
      if (isFolder(node)) {
        for (const child of children.get(node.id) ?? []) walk(child, `${prefix}${node.name}/`);
      } else if (!isSymlink(node)) {
        // A symlink (Stalwart 1.0) has no content to put in the zip.
        entries.push({ node, path: `${prefix}${node.name}` });
      }
    };
    for (const row of rows) walk(row, '');
    if (entries.length === 0) {
      Alert.alert(t('files.download_error', 'Failed to download'), t('files.empty_state_title', 'No files yet'));
      return;
    }
    clearSelection();
    setBatchBusy(`0/${entries.length}`);
    try {
      assertCanDownload();
      const bytes = await zipFiles(entries, (count) => setBatchBusy(`${count}/${entries.length}`));
      const baseName = rows.length === 1 ? rows[0].name : (path[path.length - 1]?.name ?? rootLabel);
      // Cut before the extension: a name made shorter later would lose it.
      await shareBytes(bytes, `${baseName.slice(0, 100)}.zip`, 'application/zip', { forceSheet: true });
    } catch (e) {
      const detail = e instanceof SessionSupersededError ? undefined : e instanceof Error ? e.message : String(e);
      Alert.alert(t('files.download_error', 'Failed to download'), detail);
    } finally {
      setBatchBusy(null);
    }
  }, [allNodes, clearSelection, downloadFile, path, rootLabel, t]);

  const handleRowPress = useCallback(
    (row: FileRow) => {
      if (selectionMode) {
        toggleSelect(row);
        return;
      }
      // In the trash a file can be looked at; a folder is restored before
      // it is opened. Everything else is in the row's actions.
      if (row.trash) {
        if (!isFolder(row) && !isSymlink(row) && canPreviewInApp(row)) openPreview(row);
        else setActionsTarget(row);
        return;
      }
      if (isFolder(row)) {
        setPath((p) => [...p, { id: row.id, name: row.displayName }]);
        setSearchQuery('');
        return;
      }
      // A symlink (Stalwart 1.0) has no content and holds nothing: it can be
      // renamed, moved and deleted from its actions, but not opened.
      if (isSymlink(row)) return;
      openFile(row);
    },
    [selectionMode, toggleSelect, openFile, openPreview],
  );

  const handleRowLongPress = useCallback((row: FileRow) => {
    toggleSelect(row);
  }, [toggleSelect]);

  const goBack = useCallback(() => {
    if (inTrash) setInTrash(false);
    else setPath((p) => (p.length > 0 ? p.slice(0, -1) : p));
    setSearchQuery('');
    clearSelection();
  }, [inTrash, clearSelection]);

  const openTrash = useCallback(() => {
    setInTrash(true);
    setSearchQuery('');
    clearSelection();
  }, [clearSelection]);

  // Android back closes the preview, then leaves selection mode, then goes
  // up one folder (out of the trash, which opens from the root); only at the
  // root does it switch to the Mail tab.
  const backStep = filesBackStep({
    previewOpen: previewTarget != null,
    selecting: selectionMode,
    folderDepth: inTrash ? 1 : path.length,
  });
  const handleBack = useCallback(() => {
    if (backStep === 'close-preview') setPreviewTarget(null);
    else if (backStep === 'clear-selection') clearSelection();
    else if (backStep === 'folder-up') goBack();
  }, [backStep, clearSelection, goBack]);
  useBackWhileFocused(backStep !== 'leave', handleBack);

  const toggleView = useCallback(() => {
    const next: FilesViewMode = viewMode === 'list' ? 'grid' : 'list';
    setViewOverride(next);
    setSetting('filesDefaultViewMode', next);
  }, [viewMode, setSetting]);

  const onRefresh = useCallback(() => {
    void loadFiles('refresh');
  }, [loadFiles]);

  // Explains a name the server would refuse before anything is sent: the
  // naming rules it publishes (Stalwart 0.16.6+) with 1.0's stricter ones on
  // top, or at least the "/" every server refuses. `.Trash` is refused at the
  // root, where it would become the trash (lib/files-trash). True when the
  // name can go.
  const checkName = useCallback((name: string, parentId: string | null, nodeId?: string): boolean => {
    const problem = fileNameProblem(name, getFileNameRules());
    const message = problem
      ? fileNameProblemText(problem, t)
      : name.includes('/') ? t('files.invalid_name_slash', 'Names cannot contain "/".')
      : takesTrashName(name, parentId, nodeId) ? trashNameText(t)
      : null;
    if (message) Alert.alert(t('files.invalid_name', 'Invalid name'), message);
    return !message;
  }, [t]);

  const submitNewFolder = useCallback(async () => {
    const name = newFolderName.trim();
    if (!name) return;
    if (!checkName(name, currentParentId)) return;
    if (refuseOtherLogin()) return;
    setNewFolderOpen(false);
    setNewFolderName('');
    try {
      await createFolder(name, currentParentId);
      await loadFiles('refresh');
    } catch (e) {
      Alert.alert(t('files.create_folder_error', 'Failed to create folder'), fileErrorMessage(e, t));
    }
  }, [newFolderName, currentParentId, loadFiles, checkName, refuseOtherLogin, t]);

  const submitRename = useCallback(async () => {
    if (!renameTarget) return;
    const name = composedName(renameValue.trim());
    if (!name || name === renameTarget.displayName) {
      setRenameTarget(null);
      return;
    }
    if (!checkName(name, renameTarget.parentId ?? null, renameTarget.id)) return;
    if (refuseOtherLogin()) return;
    const target = renameTarget;
    setRenameTarget(null);
    setRenameValue('');
    const oldPath = isFolder(target) ? folderPathFor(target.id) : null;
    try {
      await renameFileNode(target.id, name);
      // Stars of the folder and below it follow the new name.
      const account = useAuthStore.getState().activeAccountId;
      if (account && oldPath && oldPath !== '/') {
        useFilesPlacesStore.getState().moveFavorites(account, oldPath, oldPath.slice(0, oldPath.lastIndexOf('/') + 1) + name);
      }
      await loadFiles('refresh');
    } catch (e) {
      Alert.alert(t('files.rename_error', 'Failed to rename'), fileErrorMessage(e, t));
    }
  }, [renameTarget, renameValue, loadFiles, checkName, folderPathFor, refuseOtherLogin, t]);

  const duplicateFile = useCallback(async (row: FileRow) => {
    // A folder is copied with everything in it (webmail copyFileNode).
    if (isSymlink(row) || !fileNodeAccess(row, allNodes).duplicate) return;
    if (refuseOtherLogin()) return;
    setBusyId(row.id);
    try {
      const siblings = new Set(
        allNodes.filter((n) => (n.parentId ?? null) === (row.parentId ?? null)).map((n) => n.name),
      );
      await copyFileTree(row, allNodes, row.parentId ?? null, getUniqueName(row.name, siblings));
      await loadFiles('refresh');
    } catch (e) {
      Alert.alert(t('files.duplicate_error', 'Failed to duplicate'), fileErrorMessage(e, t));
    } finally {
      setBusyId(null);
    }
  }, [allNodes, loadFiles, refuseOtherLogin, t]);

  const performMove = useCallback(async (row: FileRow, destinationId: string | null) => {
    setMoveTarget(null);
    if ((row.parentId ?? null) === destinationId) return;
    if (refuseOtherLogin()) return;
    if (takesTrashName(row.name, destinationId, row.id)) {
      Alert.alert(t('files.move_error', 'Failed to move'), trashNameText(t));
      return;
    }
    setBusyId(row.id);
    const oldPath = isFolder(row) ? folderPathFor(row.id) : null;
    const destinationPath = folderPathFor(destinationId);
    try {
      await moveFileNode(row.id, destinationId);
      // A moved folder keeps its stars, at its new path.
      const account = useAuthStore.getState().activeAccountId;
      if (account && oldPath && destinationPath) {
        useFilesPlacesStore.getState().moveFavorites(account, oldPath, `${destinationPath === '/' ? '' : destinationPath}/${row.name}`);
      }
      await loadFiles('refresh');
    } catch (e) {
      Alert.alert(t('files.move_error', 'Failed to move'), fileErrorMessage(e, t));
    } finally {
      setBusyId(null);
    }
  }, [loadFiles, folderPathFor, refuseOtherLogin, t]);

  // Stars of deleted folders, and of those below them, go (webmail
  // deleteNode / trashResources); recent files drop off with the next
  // listing.
  const dropStarsOf = useCallback((paths: Array<string | null>) => {
    const account = useAuthStore.getState().activeAccountId;
    if (!account) return;
    for (const p of paths) if (p && p !== '/') useFilesPlacesStore.getState().dropFavoritesUnder(account, p);
  }, []);

  const cancelUpload = useCallback(() => {
    uploadAbortRef.current?.abort();
  }, []);

  const startUpload = useCallback(async () => {
    if (uploading) return;
    const picker = loadDocumentPicker();
    if (!picker) {
      Alert.alert(
        t('files.upload_error', 'Failed to upload file'),
        t('files.upload_unavailable', 'The file picker is not installed in this build. Rebuild the app to enable uploads.'),
      );
      return;
    }
    const owner = driveRef.current?.account;
    let result;
    try {
      result = await picker.getDocumentAsync({
        copyToCacheDirectory: true,
        multiple: true,
      });
    } catch (e) {
      Alert.alert(t('files.upload_error', 'Failed to upload file'), e instanceof Error ? e.message : String(e));
      return;
    }
    if (result.canceled || result.assets.length === 0) return;
    if (refuseOtherLogin(owner)) return;

    // Skip anything over the server's advertised ceiling up front instead of
    // letting the upload endpoint answer with an opaque 4xx.
    const maxSize = getMaxSizeUpload();
    const accepted: typeof result.assets = [];
    for (const asset of result.assets) {
      let size = asset.size;
      if (size == null) {
        try { size = new File(asset.uri).size ?? undefined; } catch { /* unknown size */ }
      }
      if (maxSize > 0 && size != null && size > maxSize) {
        Alert.alert(
          t('files.upload_error', 'Failed to upload file'),
          t('files.file_too_large', '"{name}" exceeds the maximum file size ({max})', {
            name: asset.name,
            max: formatFileSize(maxSize),
          }),
        );
        continue;
      }
      accepted.push(asset);
    }
    if (accepted.length === 0) return;

    const parentId = currentParentId;
    const siblingNodes = allNodes.filter((n) => (n.parentId ?? null) === parentId);
    const plan = await uploadChoices(
      accepted.map((a) => a.name),
      siblingNodes.map((n) => ({ id: n.id, name: n.name, isDirectory: isFolder(n), isSymlink: isSymlink(n) })),
      (conflict, index, total) => new Promise<ConflictAnswer>((resolve) => {
        setConflictQuestion({
          conflict,
          remaining: total - index,
          answer: (answer) => { setConflictQuestion(null); resolve(answer); },
        });
      }),
    );
    if (!plan) return;
    const toUpload = accepted.filter((a) => !plan.skip.has(a.name));
    if (toUpload.length === 0) return;
    if (refuseOtherLogin(owner)) return;

    const controller = new AbortController();
    uploadAbortRef.current = controller;
    const siblings = siblingNodes.map((n) => n.name);
    // A file picked as ".Trash" gets a number at the root, where the name is the trash's.
    if (takesTrashName(TRASH_FOLDER_NAME, parentId)) siblings.push(TRASH_FOLDER_NAME);
    // A refused file no longer stops the rest; the ones that failed are
    // reported once the batch is done.
    const { failed } = await uploadFileBatch(toUpload, parentId, siblings, {
      replace: plan.replace,
      signal: controller.signal,
      onFile: (index, name) => setUploadProgress({ current: index + 1, total: toUpload.length, name, percent: 0 }),
      onProgress: (sent, total) =>
        setUploadProgress((p) => (p ? { ...p, percent: total > 0 ? sent / total : 0 } : p)),
    }).finally(() => {
      uploadAbortRef.current = null;
      setUploadProgress(null);
    });
    await loadFiles('refresh');
    if (failed.length > 0) {
      Alert.alert(
        t('files.upload_failed', '{count, plural, one {# file could not be uploaded} other {# files could not be uploaded}}', {
          count: failed.length,
        }),
        uploadFailureDetail(failed, t),
      );
    }
  }, [uploading, currentParentId, allNodes, loadFiles, refuseOtherLogin, t]);

  // Undo of a delete: the items go back from the trash the way Restore puts
  // them back, judged against the drive as it is by then. Nothing happens
  // once another account is signed in (see undoMoveToTrash).
  const undoTrash = useCallback(async (moved: TrashMoveResult) => {
    undoToastRef.current = null;
    try {
      const result = await undoMoveToTrash(moved);
      if (!result) return;
      if (result.done.length > 0) toast.success(t('files.undo_success', 'Action undone'));
    } catch (e) {
      toast.error(t('files.undo_error', 'Failed to undo'), fileErrorMessage(e, t));
    }
    await loadFiles('refresh');
  }, [loadFiles, t]);

  // Delete in the user's own drive moves into the trash, with Undo and no
  // question, like the webmail. A drive someone shared has no trash of the
  // user's, and in the trash a delete is for good: those ask first.
  const trashRows = useCallback(async (rows: FileRow[]) => {
    if (refuseOtherLogin()) return;
    clearSelection();
    const listing = allNodes;
    const folderPaths = new Map(rows.filter((r) => isFolder(r)).map((r) => [r.id, folderPathFor(r.id)]));
    try {
      const moved = await moveToTrash(listing, rows);
      const { done, refused } = moved;
      dropStarsOf(done.map((item) => folderPaths.get(item.node.id) ?? null));
      await loadFiles('refresh');
      if (refused.length > 0) {
        Alert.alert(t('files.delete_error', 'Failed to delete'), fileErrorMessage(refused[0], t));
      }
      undoToastRef.current = toast.success(
        t('files.moved_to_trash', '{count, plural, one {Moved to trash} other {# items moved to trash}}', { count: done.length }),
        { action: { label: t('files.undo', 'Undo'), onPress: () => void undoTrash(moved) } },
      );
    } catch (e) {
      // No trash to be had here (a file named .Trash at the root, no right
      // to create folders there, a full quota): offer to delete for good.
      if (e instanceof TrashUnavailableError) setConfirmDelete({ rows, noTrash: true });
      else Alert.alert(t('files.delete_error', 'Failed to delete'), fileErrorMessage(e, t));
      await loadFiles('refresh');
    }
  }, [allNodes, clearSelection, loadFiles, undoTrash, folderPathFor, dropStarsOf, refuseOtherLogin, t]);

  const requestDelete = useCallback((rows: FileRow[]) => {
    if (rows.length === 0) return;
    if (inTrash || rows.some((r) => r.isShared)) setConfirmDelete({ rows });
    else void trashRows(rows);
  }, [inTrash, trashRows]);

  const performDelete = useCallback(async () => {
    if (!confirmDelete) return;
    const targets = confirmDelete.rows;
    setConfirmDelete(null);
    if (refuseOtherLogin()) return;
    clearSelection();
    try {
      const fromTrash = targets.flatMap((r) => (r.trash ? [r.trash] : []));
      // The server removes folder descendants (onDestroyRemoveChildren). In
      // the trash only what is still there goes (see purgeFromTrash).
      let count = targets.length;
      if (fromTrash.length > 0) count = await purgeFromTrash(fromTrash);
      else {
        const folderPaths = targets.filter((r) => isFolder(r)).map((r) => folderPathFor(r.id));
        await deleteFileNodes(targets.map((r) => r.id));
        dropStarsOf(folderPaths);
      }
      if (count > 0) {
        toast.success(t('files.deleted_forever', '{count, plural, one {Deleted permanently} other {# items deleted permanently}}', {
          count,
        }));
      }
    } catch (e) {
      Alert.alert(t('files.delete_error', 'Failed to delete'), fileErrorMessage(e, t));
    }
    await loadFiles('refresh');
  }, [confirmDelete, clearSelection, loadFiles, folderPathFor, dropStarsOf, refuseOtherLogin, t]);

  const restoreRows = useCallback(async (rows: FileRow[]) => {
    const items = rows.flatMap((r) => (r.trash ? [r.trash] : []));
    if (items.length === 0) return;
    if (refuseOtherLogin()) return;
    clearSelection();
    try {
      const { done, refused } = await restoreFromTrash(items);
      if (refused.length > 0) {
        Alert.alert(t('files.restore_error', "Couldn't restore"), fileErrorMessage(refused[0], t));
      }
      if (done.length > 0) {
        toast.success(t('files.restored', '{count, plural, one {Item restored} other {# items restored}}', { count: done.length }));
      }
    } catch (e) {
      Alert.alert(t('files.restore_error', "Couldn't restore"), fileErrorMessage(e, t));
    }
    await loadFiles('refresh');
  }, [clearSelection, loadFiles, refuseOtherLogin, t]);

  const performEmptyTrash = useCallback(async () => {
    setConfirmEmptyTrash(false);
    if (refuseOtherLogin()) return;
    clearSelection();
    try {
      await emptyTrash();
      toast.success(t('files.trash_emptied', 'Trash emptied'));
    } catch (e) {
      Alert.alert(
        t('files.empty_trash_error', "Couldn't empty the trash"),
        [failedItem(e), fileErrorMessage(e, t)].filter(Boolean).join(': '),
      );
    }
    await loadFiles('refresh');
  }, [clearSelection, loadFiles, refuseOtherLogin, t]);

  const sortLabel = t(`files.${sortKey}`, sortKey);
  const SortDirIcon = sortDir === 'desc' ? ArrowDownWideNarrow : ArrowUpNarrowWide;
  // Rows another account shared stay out, as in toggleSelect.
  const selectable = visibleFiles.filter((r) => !r.isShared);
  const allVisibleSelected = selectable.length > 0 && selectable.every((r) => selection.has(r.id));
  const toggleSelectAll = () => {
    setSelection(allVisibleSelected ? new Set() : new Set(selectable.map((r) => r.id)));
  };

  // On a wide window an open file shows beside the list instead of covering it,
  // as long as the list and preview header both fit.
  const previewDocked = isSplit && previewTarget != null && canDockFilePreview(contentWidth, insets.right);

  const renderHeader = () => {
    const canBack = path.length > 0 || inTrash;
    const headerButtons = 2;
    const titleOwnRow = previewDocked && filesTitleOnOwnRow(headerWidth, headerButtons, canBack);
    return (
      <View style={besideControls([styles.header, headerInsets])} onLayout={(e) => setHeaderWidth(e.nativeEvent.layout.width)}>
        <View style={styles.headerRow}>
          <View style={styles.headerLeft}>
            {canBack ? (
              <Pressable
                onPress={goBack}
                hitSlop={8}
                style={styles.headerBtn}
                accessibilityRole="button"
                accessibilityLabel={t('common.back', 'Back')}
              >
                <ChevronLeft size={22} color={c.text} />
              </Pressable>
            ) : null}
            {!titleOwnRow ? (
              <Text style={styles.title} numberOfLines={1}>
                {headerName}
              </Text>
            ) : null}
          </View>
          <View style={styles.headerActions}>
            <Pressable
              onPress={() => {
                setSearchOpen((v) => !v);
                if (searchOpen) setSearchQuery('');
              }}
              hitSlop={8}
              style={[styles.headerBtn, searchOpen && styles.headerBtnActive]}
              accessibilityRole="button"
              accessibilityLabel={t('files.search_placeholder', 'Search files...')}
            >
              <Search size={20} color={c.text} />
            </Pressable>
            <Pressable
              onPress={() => setHeaderMenuOpen(true)}
              hitSlop={8}
              style={styles.headerBtn}
              accessibilityRole="button"
              accessibilityLabel={t('files.context_menu', 'Actions')}
            >
              <MoreVertical size={20} color={c.text} />
            </Pressable>
          </View>
        </View>
        {titleOwnRow ? (
          <Text style={styles.title} numberOfLines={2}>
            {headerName}
          </Text>
        ) : null}
        {canBack ? (
          <Text style={styles.breadcrumb} numberOfLines={1}>
            {[rootLabel, ...(inTrash ? [trashLabel] : path.map((p) => p.name))].join(' / ')}
          </Text>
        ) : null}
        <View style={styles.toolbarRow}>
          {searchOpen ? (
            <View style={styles.searchRow}>
              <TextInput
                accessibilityLabel={t('files.search_placeholder', 'Search files...')}
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder={t('files.search_placeholder', 'Search files...')}
                placeholderTextColor={c.textMuted}
                style={styles.searchInput}
                autoFocus
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Pressable
                onPress={() => {
                  setSearchQuery('');
                  setSearchOpen(false);
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t('files.clear_search', 'Clear search')}
              >
                <X size={18} color={c.textMuted} />
              </Pressable>
            </View>
          ) : (
            <>
              <View style={styles.toolbarLeft}>
                <Pressable
                  onPress={toggleSelectAll}
                  hitSlop={10}
                  style={[styles.selectAllBtn, selectable.length === 0 && { opacity: 0.5 }]}
                  disabled={selectable.length === 0}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: allVisibleSelected, disabled: selectable.length === 0 }}
                  accessibilityLabel={t('files.select_all', 'Select all')}
                >
                  <View style={[styles.checkbox, allVisibleSelected && styles.checkboxSelected]}>
                    {allVisibleSelected ? <Check size={13} color={c.primaryForeground} /> : null}
                  </View>
                </Pressable>
                <Pressable
                  onPress={() => setSortSheetOpen(true)}
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                  style={styles.sortTrigger}
                  accessibilityRole="button"
                  accessibilityLabel={t('files.settings_default_sort', 'Default sort')}
                >
                  <Text style={styles.sortTriggerText}>{sortLabel}</Text>
                  <SortDirIcon size={14} color={c.textMuted} />
                </Pressable>
              </View>
              {inTrash ? (
                <Pressable
                  onPress={() => setConfirmEmptyTrash(true)}
                  hitSlop={6}
                  style={[styles.emptyTrashBtn, trashItems.length === 0 && { opacity: 0.5 }]}
                  disabled={trashItems.length === 0}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: trashItems.length === 0 }}
                >
                  <TrashX size={14} color={c.error} />
                  <Text style={styles.emptyTrashText}>{t('files.empty_trash', 'Empty trash')}</Text>
                </Pressable>
              ) : null}
            </>
          )}
        </View>
        {uploadProgress ? (
          <View style={styles.progressRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.progressText} numberOfLines={1}>
                {t('files.uploading_progress', 'Uploading {current}/{total} · {name}', {
                  current: uploadProgress.current,
                  total: uploadProgress.total,
                  name: uploadProgress.name,
                })}
              </Text>
              <View style={styles.progressTrack}>
                <View style={[styles.progressBar, { width: `${Math.round(uploadProgress.percent * 100)}%` }]} />
              </View>
            </View>
            <Text style={styles.progressPercent}>{Math.round(uploadProgress.percent * 100)}%</Text>
            <Pressable onPress={cancelUpload} hitSlop={8} accessibilityLabel={t('files.cancel', 'Cancel')}>
              <X size={18} color={c.text} />
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  };

  // Where a deleted item came from, on its row in the trash.
  const trashOrigin = (item: TrashedItem): string | null => {
    const from = trashOriginPath(item, trashPlacesNow);
    if (from === null) return null;
    return t('files.deleted_from', 'Deleted from {folder}', {
      folder: from === '/' ? t('files.my_files', 'My files') : from,
    });
  };

  const renderIcon = (item: FileRow, size: number) => {
    const isDir = isFolder(item);
    const thumb = !isDir && showThumbnails ? thumbnailSource(item) : null;
    if (thumb) {
      return (
        <Image
          source={thumb}
          style={{ width: size, height: size, borderRadius: radius.sm, backgroundColor: c.muted }}
          resizeMode="cover"
          accessibilityIgnoresInvertColors
        />
      );
    }
    if (!showIcons) return <View style={{ width: size, height: size }} />;
    if (isSymlink(item)) return <FileSymlink size={size} color={c.textMuted} />;
    const Icon = isDir ? Folder : pickFileIcon(item.displayName);
    const tint = isDir
      ? (coloredIcons ? c.calendar.blue : c.textMuted)
      : (coloredIcons ? fileIconColor(item.displayName, c) : c.textMuted);
    return <Icon size={size} color={tint} />;
  };

  const renderRow = (item: FileRow) => {
    const isDir = isFolder(item);
    const selected = selection.has(item.id);
    const busy = busyId === item.id;
    const sharedOut = !!item.shareWith && Object.keys(item.shareWith).length > 0;
    const modified = rowDateOf(item);
    const origin = item.trash ? trashOrigin(item.trash) : null;
    return (
      <Pressable
        onPress={() => handleRowPress(item)}
        onLongPress={() => handleRowLongPress(item)}
        delayLongPress={300}
        style={({ pressed }) => [
          styles.fileRow,
          selected && { backgroundColor: c.selection },
          pressed && !selected && { backgroundColor: c.surfaceHover },
        ]}
      >
        {selectionMode ? (
          <View style={[styles.checkbox, selected && styles.checkboxSelected]}>
            {selected ? <Check size={13} color={c.primaryForeground} /> : null}
          </View>
        ) : null}
        {renderIcon(item, showThumbnails && !isDir && isImageName(item.displayName) ? 36 : 20)}
        <View style={styles.fileInfo}>
          <View style={styles.fileNameRow}>
            <Text style={styles.fileName} numberOfLines={1}>
              {item.displayName}
            </Text>
            {item.isShared || sharedOut ? <Share size={14} color={c.primary} /> : null}
          </View>
          <View style={styles.fileMetaRow}>
            {origin ? (
              <Text style={[styles.fileMeta, styles.fileMetaShrink]} numberOfLines={1}>{origin}</Text>
            ) : null}
            {item.isShared && item.accountName ? (
              <Text style={styles.fileMeta} numberOfLines={1}>
                {t('files.shared_by', 'Shared by {name}', { name: item.accountName })}
              </Text>
            ) : null}
            {isSymlink(item) ? (
              <Text style={styles.fileMeta}>{t('files.symlink', 'Symbolic link')}</Text>
            ) : null}
            {item.size != null && !isDir ? (
              <Text style={styles.fileMeta}>{formatFileSize(item.size)}</Text>
            ) : null}
            {modified ? (
              <Text style={styles.fileMeta}>{formatModified(modified)}</Text>
            ) : null}
          </View>
        </View>
        {busy ? (
          <ActivityIndicator size="small" color={c.textMuted} />
        ) : !selectionMode ? (
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              setActionsTarget(item);
            }}
            hitSlop={8}
            style={styles.rowMore}
            accessibilityRole="button"
            accessibilityLabel={t('files.context_menu', 'Actions')}
          >
            <MoreVertical size={18} color={c.textMuted} />
          </Pressable>
        ) : null}
      </Pressable>
    );
  };

  const renderGridCell = (item: FileRow) => {
    const isDir = isFolder(item);
    const selected = selection.has(item.id);
    const sharedOut = !!item.shareWith && Object.keys(item.shareWith).length > 0;
    return (
      <Pressable
        onPress={() => handleRowPress(item)}
        onLongPress={() => handleRowLongPress(item)}
        delayLongPress={300}
        style={({ pressed }) => [
          styles.gridItem,
          selected && { backgroundColor: c.primaryBg },
          pressed && !selected && { backgroundColor: c.surfaceHover },
        ]}
      >
        {renderIcon(item, showThumbnails && !isDir && isImageName(item.displayName) ? 64 : 36)}
        <View style={styles.gridNameRow}>
          <Text style={styles.gridName} numberOfLines={2}>
            {item.displayName}
          </Text>
          {item.isShared || sharedOut ? <Share size={12} color={c.primary} /> : null}
        </View>
        {item.isShared && item.accountName ? (
          <Text style={styles.gridMeta} numberOfLines={1}>
            {t('files.shared_by', 'Shared by {name}', { name: item.accountName })}
          </Text>
        ) : isSymlink(item) ? (
          <Text style={styles.gridMeta} numberOfLines={1}>
            {t('files.symlink', 'Symbolic link')}
          </Text>
        ) : item.size != null && !isDir ? (
          <Text style={styles.gridMeta} numberOfLines={1}>
            {formatFileSize(item.size)}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  // Starred folders and recent files, listed above the root's files (the
  // webmail's sidebar sections). A star whose folder is gone is not shown.
  const showPlaces = path.length === 0 && !inTrash && !searchQuery.trim();
  const starredFolders = useMemo(
    () => places.favorites.flatMap((p) => {
      const stack = resolveFolderPath(driveNodes, p);
      return stack && stack.length > 0 ? [{ path: p, stack }] : [];
    }),
    [places.favorites, driveNodes],
  );
  const recentFiles = places.recent.slice(0, RECENT_FILES_SHOWN);
  const openFolderStack = (stack: FolderStep[]) => {
    setInTrash(false);
    setPath(stack);
    setSearchQuery('');
    clearSelection();
  };
  // A recent file can live in any folder: open that folder, then the file.
  const openRecent = (id: string, reveal = false) => {
    const place = nodePlace(driveNodes, id);
    if (!place || isFolder(place.node)) {
      toast.error(t('deep_link.file_not_found', 'This file is no longer available.'));
      return;
    }
    openFolderStack(place.stack);
    if (!reveal && !isSymlink(place.node)) openFile({ ...place.node, displayName: place.node.name });
  };
  // A sheet, not an Alert: an Android alert shows at most three buttons, so
  // the recent file's Cancel was dropped, and it ignores Back and outside
  // taps. Same items as the webmail's sidebar menu (files-sidebar.tsx).
  const recentActions = (id: string, name: string) => {
    setPlaceMenu({
      title: name,
      actions: [
        { key: 'open', label: t('files.open', 'Open'), icon: Eye, onPress: () => openRecent(id) },
        { key: 'reveal', label: t('files.show_in_folder', 'Show in folder'), icon: FolderOpen, onPress: () => openRecent(id, true) },
        {
          key: 'remove',
          label: t('files.remove_from_recent', 'Remove from recent'),
          icon: X,
          onPress: () => {
            if (activeAccountId) useFilesPlacesStore.getState().removeRecentFiles(activeAccountId, [id]);
          },
        },
      ],
    });
  };
  const starredActions = (folderPath: string, name: string, stack: FolderStep[]) => {
    setPlaceMenu({
      title: name,
      actions: [
        { key: 'open', label: t('files.open', 'Open'), icon: FolderOpen, onPress: () => openFolderStack(stack) },
        {
          key: 'unstar',
          label: t('files.unstar', 'Remove star'),
          icon: Star,
          onPress: () => {
            if (activeAccountId) useFilesPlacesStore.getState().toggleFavorite(activeAccountId, folderPath);
          },
        },
      ],
    });
  };
  const placesHeader = showPlaces && (starredFolders.length > 0 || recentFiles.length > 0) ? (
    <View style={styles.places}>
      {starredFolders.length > 0 ? (
        <Text style={styles.placesTitle} accessibilityRole="header">{t('files.favorites', 'Starred')}</Text>
      ) : null}
      {starredFolders.map(({ path: folderPath, stack }) => {
        const name = stack[stack.length - 1].name;
        return (
          <Pressable
            key={folderPath}
            onPress={() => openFolderStack(stack)}
            onLongPress={() => starredActions(folderPath, name, stack)}
            delayLongPress={300}
            style={({ pressed }) => [styles.fileRow, pressed && { backgroundColor: c.surfaceHover }]}
            accessibilityRole="button"
          >
            <Star size={20} color={c.starred} fill={c.starred} />
            <Text style={[styles.fileName, styles.placeName]} numberOfLines={1}>{name}</Text>
            <Pressable
              onPress={() => starredActions(folderPath, name, stack)}
              hitSlop={8}
              style={styles.rowMore}
              accessibilityRole="button"
              accessibilityLabel={t('files.context_menu', 'Actions')}
            >
              <MoreVertical size={18} color={c.textMuted} />
            </Pressable>
          </Pressable>
        );
      })}
      {recentFiles.length > 0 ? (
        <Text style={styles.placesTitle} accessibilityRole="header">{t('files.recent', 'Recent')}</Text>
      ) : null}
      {recentFiles.map((entry) => {
        const Icon = pickFileIcon(entry.name);
        return (
          <Pressable
            key={entry.id}
            onPress={() => openRecent(entry.id)}
            onLongPress={() => recentActions(entry.id, entry.name)}
            delayLongPress={300}
            style={({ pressed }) => [styles.fileRow, pressed && { backgroundColor: c.surfaceHover }]}
            accessibilityRole="button"
          >
            {showIcons ? (
              <Icon size={20} color={coloredIcons ? fileIconColor(entry.name, c) : c.textMuted} />
            ) : <History size={20} color={c.textMuted} />}
            <Text style={[styles.fileName, styles.placeName]} numberOfLines={1}>{entry.name}</Text>
            <Pressable
              onPress={() => recentActions(entry.id, entry.name)}
              hitSlop={8}
              style={styles.rowMore}
              accessibilityRole="button"
              accessibilityLabel={t('files.context_menu', 'Actions')}
            >
              <MoreVertical size={18} color={c.textMuted} />
            </Pressable>
          </Pressable>
        );
      })}
      <Text style={styles.placesTitle} accessibilityRole="header">{rootLabel}</Text>
    </View>
  ) : null;

  // A `/files/<folder>?preview=<name>` link (webmail files-app): once the
  // drive is listed, walk to the folder and open the file there. A link into
  // a shared drive names the node by id (`?shared=`).
  const applyFilesLink = (link: FilesLink) => {
    let stack: FolderStep[] | null = null;
    let fileNode: FileNode | undefined;
    if (link.shared) {
      const place = nodePlace(driveNodes, link.shared);
      if (place && isFolder(place.node)) stack = [...place.stack, { id: place.node.id, name: place.node.name }];
      else if (place) {
        stack = place.stack;
        fileNode = place.node;
      }
    } else if (link.path === `/${TRASH_FOLDER_NAME}`) {
      setPath([]);
      setInTrash(true);
      setSearchQuery('');
      clearSelection();
      return;
    } else {
      stack = resolveFolderPath(driveNodes.filter((n) => !n.isShared), link.path);
    }
    if (!stack) {
      toast.error(link.preview
        ? t('deep_link.file_not_found', 'This file is no longer available.')
        : t('deep_link.folder_not_found', 'This folder is no longer available.'));
      return;
    }
    openFolderStack(stack);
    if (!link.preview && !fileNode) return;
    const parentId = stack.length > 0 ? stack[stack.length - 1].id : null;
    const target = fileNode ?? listFolder(driveNodes, parentId).find((n) => n.name === link.preview && !isFolder(n));
    const row = target ? { ...target, displayName: target.name } : null;
    if (row && !isSymlink(row) && canPreviewInApp(row)) openPreview(row);
    else toast.error(t('deep_link.file_not_found', 'This file is no longer available.'));
  };
  const applyFilesLinkRef = useRef(applyFilesLink);
  applyFilesLinkRef.current = applyFilesLink;
  const pendingFilesLink = usePendingFilesLink((s) => s.link);
  useEffect(() => {
    // Wait for the listing: the walk needs the drive's folders.
    if (!pendingFilesLink || loading || !driveRef.current?.account) return;
    const link = usePendingFilesLink.getState().consume();
    if (link) applyFilesLinkRef.current(link);
  }, [pendingFilesLink, loading]);

  let body: React.ReactNode;
  if (loading && !refreshing) {
    body = (
      <View style={styles.center}>
        <ActivityIndicator color={c.primary} />
      </View>
    );
  } else if (error) {
    body = (
      <View style={styles.center}>
        <Text style={styles.errorText}>{error}</Text>
        <TouchableOpacity
          style={styles.retryButton}
          onPress={() => void loadFiles()}
        >
          <Text style={styles.retryText}>{t('files.retry', 'Retry')}</Text>
        </TouchableOpacity>
      </View>
    );
  } else if (visibleFiles.length === 0 && inTrash && !searchQuery.trim()) {
    body = (
      <View style={styles.center}>
        <Trash2 size={48} color={c.textMuted} />
        <Text style={styles.emptyText}>{t('files.trash_empty_title', 'Trash is empty')}</Text>
        <Text style={styles.emptyHint}>
          {t('files.trash_empty_hint', 'Deleted files stay here until you empty the trash.')}
        </Text>
      </View>
    );
  } else if (visibleFiles.length === 0) {
    body = (
      <View style={styles.center}>
        <Folder size={48} color={c.textMuted} />
        <Text style={styles.emptyText}>
          {searchQuery.trim()
            ? t('files.no_results', 'No files match your search')
            : path.length > 0
              ? t('files.folder_empty', 'This folder is empty')
              : t('files.empty_state_title', 'No files yet')}
        </Text>
      </View>
    );
  } else if (viewMode === 'grid') {
    body = (
      <FlatList
        data={visibleFiles}
        // A new column count needs a fresh list.
        key={`grid-${grid.columns}`}
        numColumns={grid.columns}
        keyExtractor={(item) => item.id}
        columnWrapperStyle={styles.gridRow}
        contentContainerStyle={styles.gridContent}
        onLayout={(e) => setGridWidth(Math.round(e.nativeEvent.layout.width))}
        renderItem={({ item }) => <View style={{ width: grid.cellWidth }}>{renderGridCell(item)}</View>}
        ListHeaderComponent={placesHeader}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={c.primary} />
        }
      />
    );
  } else {
    body = (
      <FlatList
        data={visibleFiles}
        key="list"
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => renderRow(item)}
        ListHeaderComponent={placesHeader}
        contentContainerStyle={styles.listContent}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={c.primary} />
        }
      />
    );
  }

  // The preview steps through the folder's other files it can show, in the
  // order of the list (webmail previewNeighbours).
  const previewable = useMemo(
    () => visibleFiles.filter((r) => !isFolder(r) && !isSymlink(r) && canPreviewInApp(r)),
    [visibleFiles],
  );
  const { previous: previousFile, next: nextFile } = previewNeighbours(previewable, previewTarget);
  const showPrevious = previousFile ? () => openPreview(previousFile) : undefined;
  const showNext = nextFile ? () => openPreview(nextFile) : undefined;

  return (
    <View
      style={[styles.container, previewDocked && styles.splitRow, { paddingLeft: insets.left, paddingRight: insets.right }]}
      onLayout={(e) => setContentWidth(e.nativeEvent.layout.width - insets.left - insets.right)}
    >
      <View style={[styles.listColumn, previewDocked && { flex: 0, width: filesListWidth(contentWidth) }]}>
        {renderHeader()}
        <OfflineBanner />
        <OrgAnnouncementBanner />
        {body}
        {canCreateHere && !selectionMode ? (
          <Pressable
            onPress={() => setCreateSheetOpen(true)}
            style={({ pressed }) => [
              styles.fab,
              { right: spacing.lg + insets.right },
              pressed && styles.fabPressed,
            ]}
            accessibilityRole="button"
            accessibilityLabel={t('files.new', 'New')}
          >
            <Plus size={24} color={c.primaryForeground} />
          </Pressable>
        ) : null}
        {selectionMode ? (() => {
          const selectedRows = visibleFiles.filter((r) => selection.has(r.id));
          return (
            <View style={styles.selectionBar}>
              <Pressable
                onPress={clearSelection}
                hitSlop={8}
                style={styles.selectionClearBtn}
                accessibilityRole="button"
                accessibilityLabel={t('files.clear_selection', 'Clear selection')}
              >
                <X size={20} color={c.text} />
              </Pressable>
              <Text style={styles.selectionCount} numberOfLines={1}>
                {t('files.selected_count', '{count, plural, one {1 selected} other {# selected}}', { count: selection.size })}
              </Text>
              {inTrash ? (
                <Pressable
                  onPress={() => void restoreRows(selectedRows)}
                  style={({ pressed }) => [styles.selectionPrimaryBtn, pressed && styles.fabPressed]}
                  accessibilityRole="button"
                >
                  <Restore size={16} color={c.primaryForeground} />
                  <Text style={styles.selectionPrimaryText}>{t('files.restore', 'Restore')}</Text>
                </Pressable>
              ) : (
                <Pressable
                  onPress={() => void downloadSelection(selectedRows)}
                  disabled={batchBusy != null}
                  style={({ pressed }) => [styles.selectionPrimaryBtn, pressed && styles.fabPressed]}
                  accessibilityRole="button"
                >
                  {batchBusy != null ? (
                    <ActivityIndicator size="small" color={c.primaryForeground} />
                  ) : (
                    <Download size={16} color={c.primaryForeground} />
                  )}
                  <Text style={styles.selectionPrimaryText}>{t('files.download', 'Download')}</Text>
                </Pressable>
              )}
              <Pressable
                testID="files-selection-actions"
                onPress={() => setSelectionMenuOpen(true)}
                hitSlop={8}
                style={styles.headerBtn}
                accessibilityRole="button"
                accessibilityLabel={t('files.context_menu', 'Actions')}
              >
                <MoreVertical size={20} color={c.text} />
              </Pressable>
            </View>
          );
        })() : null}
      </View>
      {previewDocked && (
        <View style={styles.previewPane}>
          <FilePreviewModal
            docked
            file={previewTarget}
            onClose={() => setPreviewTarget(null)}
            onPrevious={showPrevious}
            onNext={showNext}
          />
        </View>
      )}

      <PromptModal
        visible={newFolderOpen}
        title={t('files.new_folder', 'New Folder')}
        placeholder={t('files.new_folder_name', 'Folder name')}
        confirmText={t('files.create', 'Create')}
        cancelText={t('files.cancel', 'Cancel')}
        value={newFolderName}
        onChange={setNewFolderName}
        onCancel={() => {
          setNewFolderOpen(false);
          setNewFolderName('');
        }}
        onSubmit={submitNewFolder}
      />

      <PromptModal
        visible={renameTarget != null}
        title={t('files.rename_title', 'Rename')}
        placeholder={t('files.new_name', 'New name')}
        confirmText={t('files.rename', 'Rename')}
        cancelText={t('files.cancel', 'Cancel')}
        value={renameValue}
        onChange={setRenameValue}
        onCancel={() => {
          setRenameTarget(null);
          setRenameValue('');
        }}
        onSubmit={submitRename}
      />

      <ActionsSheet
        target={actionsTarget}
        access={actionsTarget ? fileNodeAccess(actionsTarget, allNodes) : null}
        sharingEnabled={sharingEnabled}
        t={t}
        onClose={() => setActionsTarget(null)}
        onPreview={openPreview}
        onOpenWith={(r) => void openFileWith(r)}
        onDownload={(r) => void downloadFile(r)}
        onShare={setShareTarget}
        onMove={setMoveTarget}
        onDuplicate={(r) => void duplicateFile(r)}
        onRename={(r) => {
          setRenameTarget(r);
          setRenameValue(r.displayName);
        }}
        onDelete={(r) => requestDelete([r])}
        onRestore={(r) => void restoreRows([r])}
        starred={actionsTarget && isFolder(actionsTarget) && !actionsTarget.trash
          ? places.favorites.includes(folderPathFor(actionsTarget.id) ?? '')
          : null}
        onToggleStar={toggleStar}
      />

      <FolderPickerSheet
        target={moveTarget}
        allNodes={driveNodes}
        rootLabel={rootLabel}
        t={t}
        onClose={() => setMoveTarget(null)}
        onPick={(destinationId) => moveTarget && void performMove(moveTarget, destinationId)}
      />

      <PlaceActionsSheet menu={placeMenu} t={t} onClose={() => setPlaceMenu(null)} />

      <ActionListSheet
        visible={headerMenuOpen}
        onClose={() => setHeaderMenuOpen(false)}
        title={headerName}
        items={[
          ...(canCreateHere ? [
            {
              key: 'new-folder',
              icon: <FolderPlus size={16} color={c.textSecondary} />,
              label: t('files.new_folder', 'New Folder'),
              onPress: () => setNewFolderOpen(true),
            },
            {
              key: 'upload',
              icon: <Upload size={16} color={c.textSecondary} />,
              label: t('files.upload', 'Upload'),
              onPress: () => { void startUpload(); },
            },
          ] satisfies ActionListItem[] : []),
          {
            key: 'toggle-view',
            icon: viewMode === 'list' ? <LayoutGrid size={16} color={c.textSecondary} /> : <LayoutList size={16} color={c.textSecondary} />,
            label: viewMode === 'list' ? t('files.grid_view', 'Grid view') : t('files.list_view', 'List view'),
            onPress: toggleView,
          },
          ...(path.length === 0 && !inTrash ? [{
            key: 'trash',
            icon: <Trash2 size={16} color={c.textSecondary} />,
            label: trashLabel,
            onPress: openTrash,
          }] : []),
        ]}
      />

      <ActionListSheet
        visible={createSheetOpen}
        onClose={() => setCreateSheetOpen(false)}
        title={t('files.new', 'New')}
        items={[
          {
            key: 'upload',
            icon: <Upload size={16} color={c.textSecondary} />,
            label: t('files.upload', 'Upload'),
            onPress: () => { void startUpload(); },
          },
          {
            key: 'new-folder',
            icon: <FolderPlus size={16} color={c.textSecondary} />,
            label: t('files.new_folder', 'New Folder'),
            onPress: () => setNewFolderOpen(true),
          },
        ]}
      />

      <ActionListSheet
        visible={selectionMenuOpen}
        onClose={() => setSelectionMenuOpen(false)}
        title={t('files.selected_count', '{count, plural, one {1 selected} other {# selected}}', { count: selection.size })}
        items={[
          ...(!allVisibleSelected ? [{
            key: 'select-all',
            icon: <Check size={16} color={c.textSecondary} />,
            label: t('files.select_all', 'Select all'),
            onPress: toggleSelectAll,
          }] : []),
          {
            key: 'delete',
            icon: <Trash2 size={16} color={c.error} />,
            label: inTrash ? t('files.delete_forever', 'Delete permanently') : t('files.delete', 'Delete'),
            onPress: () => requestDelete(visibleFiles.filter((r) => selection.has(r.id))),
            destructive: true,
          },
        ]}
      />

      <SortSheet
        visible={sortSheetOpen}
        sortKey={sortKey}
        sortDir={sortDir}
        t={t}
        onClose={() => setSortSheetOpen(false)}
        onChangeKey={(k) => setSetting('filesDefaultSortKey', k)}
        onChangeDir={(d) => setSetting('filesDefaultSortDir', d)}
      />

      {!previewDocked && (
        <FilePreviewModal
          file={previewTarget}
          onClose={() => setPreviewTarget(null)}
          onPrevious={showPrevious}
          onNext={showNext}
        />
      )}

      <UploadConflictDialog question={conflictQuestion} />
      <ShareSheet
        node={shareTarget}
        onClose={() => setShareTarget(null)}
        onChanged={() => void loadFiles('refresh')}
      />

      <Dialog
        visible={confirmDelete != null}
        title={t('files.delete_forever_title', '{count, plural, one {Delete permanently?} other {Delete # items permanently?}}', {
          count: confirmDelete?.rows.length ?? 1,
        })}
        message={
          confirmDelete?.noTrash
            ? t('files.trash_unavailable_message', "{count, plural, one {This item} other {These # items}} can't be moved to the trash. Delete permanently instead? You can't undo this.", {
              count: confirmDelete.rows.length,
            })
            : confirmDelete && confirmDelete.rows.length > 1
            ? t('files.delete_forever_message_count', "{count, plural, one {1 item} other {# items}} will be deleted. You can't undo this.", {
              count: confirmDelete.rows.length,
            })
            : t('files.delete_forever_message', "\"{name}\" will be deleted. You can't undo this.", {
              name: confirmDelete?.rows[0]?.displayName ?? '',
            })
        }
        variant="destructive"
        confirmText={t('files.delete_forever', 'Delete permanently')}
        cancelText={t('files.cancel', 'Cancel')}
        onConfirm={() => void performDelete()}
        onCancel={() => setConfirmDelete(null)}
      />

      <Dialog
        visible={confirmEmptyTrash}
        title={t('files.empty_trash_title', 'Empty trash?')}
        message={t('files.empty_trash_message', "{count, plural, one {The item in the trash} other {All # items in the trash}} will be deleted permanently. You can't undo this.", {
          count: trashItems.length,
        })}
        variant="destructive"
        confirmText={t('files.empty_trash', 'Empty trash')}
        cancelText={t('files.cancel', 'Cancel')}
        onConfirm={() => void performEmptyTrash()}
        onCancel={() => setConfirmEmptyTrash(false)}
      />
    </View>
  );
}

interface PromptModalProps {
  visible: boolean;
  title: string;
  placeholder: string;
  confirmText: string;
  cancelText: string;
  value: string;
  onChange: (v: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

function PromptModal(props: PromptModalProps) {
  const c = useColors();
  // Centred above the keyboard, so the name field and its button stay visible.
  const bottomInset = useSheetBottomInset(props.visible);
  const styles = React.useMemo(() => makePromptStyles(c), [c]);
  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS}
      visible={props.visible}
      transparent
      animationType="fade"
      onRequestClose={props.onCancel}
    >
      <TouchableWithoutFeedback accessible={false} onPress={props.onCancel}>
        <View style={[styles.backdrop, { paddingBottom: spacing.lg + bottomInset }]}>
          <TouchableWithoutFeedback accessible={false}>
            <View style={styles.dialog}>
              <Text style={styles.title}>{props.title}</Text>
              <TextInput
                accessibilityLabel={props.placeholder ?? props.title}
                value={props.value}
                onChangeText={props.onChange}
                placeholder={props.placeholder}
                placeholderTextColor={c.textMuted}
                style={styles.input}
                autoFocus
                returnKeyType="done"
                onSubmitEditing={props.onSubmit}
              />
              <View style={styles.row}>
                <Pressable onPress={props.onCancel} style={styles.btnGhost}>
                  <Text style={styles.btnGhostText}>{props.cancelText}</Text>
                </Pressable>
                <Pressable
                  onPress={props.onSubmit}
                  style={[styles.btnPrimary, !props.value.trim() && { opacity: 0.5 }]}
                  disabled={!props.value.trim()}
                >
                  <Text style={styles.btnPrimaryText}>{props.confirmText}</Text>
                </Pressable>
              </View>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

interface ActionsSheetProps {
  target: FileRow | null;
  /** The writes the target allows (lib/files-access). */
  access: FileNodeAccess | null;
  sharingEnabled: boolean;
  t: Translate;
  onClose: () => void;
  onPreview: (r: FileRow) => void;
  onOpenWith: (r: FileRow) => void;
  onDownload: (r: FileRow) => void;
  onShare: (r: FileRow) => void;
  onMove: (r: FileRow) => void;
  onDuplicate: (r: FileRow) => void;
  onRename: (r: FileRow) => void;
  onDelete: (r: FileRow) => void;
  /** For a row of the trash: put it back where it came from. */
  onRestore: (r: FileRow) => void;
  /** For a folder: whether it is starred; null hides Star. */
  starred: boolean | null;
  onToggleStar: (r: FileRow) => void;
}

/**
 * What a menu shows: the last value it was opened with, kept while the menu
 * slides out.
 */
function useLastShown<T>(value: T | null): T | null {
  const last = useRef(value);
  if (value) last.current = value;
  return last.current;
}

/**
 * What a menu does once it is gone, unless another account was opened while
 * it slid out: the row is one of the drive the menu was opened in.
 */
function inThisAccount(action: () => void): () => void {
  const account = useAuthStore.getState().activeAccountId;
  return () => {
    if (useAuthStore.getState().activeAccountId === account) action();
  };
}

/**
 * The menu of a row. It closes first and then runs what was picked: a dialog
 * or sheet the action opens only shows on iOS once this one is gone.
 */
function ActionsSheet({
  target: openTarget, access: openAccess, sharingEnabled, t, onClose, onPreview, onOpenWith, onDownload, onShare, onMove, onDuplicate,
  onRename, onDelete, onRestore, starred: openStarred, onToggleStar,
}: ActionsSheetProps) {
  const visible = openTarget != null;
  const shown = useLastShown(openTarget && openAccess ? { target: openTarget, access: openAccess, starred: openStarred } : null);
  const afterDismiss = useRef(createAfterDismissQueue(Platform.OS)).current;
  // Centred on a wide window, clear of side insets in landscape.
  const sheetInsets = useSheetInsets();
  const bottomInset = useSheetBottomInset(visible);
  const formatModified = useFormatModified();
  const c = useColors();
  const styles = React.useMemo(() => makeSheetStyles(c), [c]);
  if (!shown) return null;
  const { target, access, starred } = shown;
  const pick = (action: (r: FileRow) => void) => () => {
    onClose();
    afterDismiss.run(inThisAccount(() => action(target)));
  };
  const isDir = isFolder(target);
  // A symlink (Stalwart 1.0) has no content: it can be renamed, moved and
  // deleted, but not previewed, opened, downloaded, duplicated or shared.
  const link = isSymlink(target);
  const isFile = !isDir && !link;
  // Owned nodes report full rights (or no myRights at all); shared-with-me
  // nodes are shared on by their owner, and get the writes their rights
  // allow (`access`).
  const canShare = sharingEnabled && !link && !target.isShared && (target.myRights?.mayShare ?? true);
  const modified = rowDateOf(target);
  // A deleted item can be restored, looked at or deleted for good, nothing else.
  if (target.trash) {
    return (
      <Modal supportedOrientations={MODAL_ORIENTATIONS} visible={visible} transparent animationType="slide" onRequestClose={onClose} onDismiss={afterDismiss.flush}>
        <TouchableWithoutFeedback accessible={false} onPress={onClose}>
          <View style={[styles.backdrop, { paddingLeft: sheetInsets.left, paddingRight: sheetInsets.right }]}>
            <TouchableWithoutFeedback accessible={false}>
              <View style={[styles.sheet, { paddingBottom: spacing.xxl + bottomInset }]}>
                <Text style={styles.sheetTitle} numberOfLines={1}>
                  {target.displayName}
                </Text>
                <Text style={styles.sheetMeta} numberOfLines={1}>
                  {[
                    isDir ? t('files.folder', 'Folder') : link ? t('files.symlink', 'Symbolic link') : (target.type || t('files.file', 'File')),
                    isFile && target.size != null ? formatFileSize(target.size) : null,
                    modified ? `${t('files.deleted', 'Deleted')} ${formatModified(modified)}` : null,
                  ].filter(Boolean).join(' · ')}
                </Text>
                <Pressable style={styles.action} onPress={pick(onRestore)}>
                  <Restore size={18} color={c.text} />
                  <Text style={styles.actionLabel}>{t('files.restore', 'Restore')}</Text>
                </Pressable>
                {isFile && canPreviewInApp(target) ? (
                  <Pressable style={styles.action} onPress={pick(onPreview)}>
                    <Eye size={18} color={c.text} />
                    <Text style={styles.actionLabel}>{t('files.preview', 'Preview')}</Text>
                  </Pressable>
                ) : null}
                {isFile ? (
                  <Pressable style={styles.action} onPress={pick(onDownload)}>
                    <Download size={18} color={c.text} />
                    <Text style={styles.actionLabel}>{t('files.download', 'Download')}</Text>
                  </Pressable>
                ) : null}
                <Pressable style={styles.action} onPress={pick(onDelete)}>
                  <Trash2 size={18} color={c.error} />
                  <Text style={[styles.actionLabel, { color: c.error }]}>{t('files.delete_forever', 'Delete permanently')}</Text>
                </Pressable>
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>
    );
  }
  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS} visible={visible} transparent animationType="slide" onRequestClose={onClose} onDismiss={afterDismiss.flush}>
      <TouchableWithoutFeedback accessible={false} onPress={onClose}>
        <View style={[styles.backdrop, { paddingLeft: sheetInsets.left, paddingRight: sheetInsets.right }]}>
          <TouchableWithoutFeedback accessible={false}>
            <View style={[styles.sheet, { paddingBottom: spacing.xxl + bottomInset }]}>
              <Text style={styles.sheetTitle} numberOfLines={1}>
                {target.displayName}
              </Text>
              <Text style={styles.sheetMeta} numberOfLines={1}>
                {[
                  isDir ? t('files.folder', 'Folder')
                    : link ? t('files.symlink', 'Symbolic link')
                      : (target.type || t('files.file', 'File')),
                  isFile && target.size != null ? formatFileSize(target.size) : null,
                  modified ? formatModified(modified) : null,
                ].filter(Boolean).join(' · ')}
              </Text>
              {isFile && canPreviewInApp(target) ? (
                <Pressable style={styles.action} onPress={pick(onPreview)}>
                  <Eye size={18} color={c.text} />
                  <Text style={styles.actionLabel}>{t('files.preview', 'Preview')}</Text>
                </Pressable>
              ) : null}
              {isFile ? (
                <Pressable style={styles.action} onPress={pick(onOpenWith)}>
                  <ExternalLink size={18} color={c.text} />
                  <Text style={styles.actionLabel}>{t('files.open_with', 'Open with…')}</Text>
                </Pressable>
              ) : null}
              {isFile ? (
                <Pressable style={styles.action} onPress={pick(onDownload)}>
                  <Download size={18} color={c.text} />
                  <Text style={styles.actionLabel}>{t('files.download', 'Download')}</Text>
                </Pressable>
              ) : null}
              {starred !== null ? (
                <Pressable style={styles.action} onPress={pick(onToggleStar)}>
                  <Star size={18} color={starred ? c.starred : c.text} fill={starred ? c.starred : 'transparent'} />
                  <Text style={styles.actionLabel}>{starred ? t('files.unstar', 'Remove star') : t('files.star', 'Star')}</Text>
                </Pressable>
              ) : null}
              {canShare ? (
                <Pressable style={styles.action} onPress={pick(onShare)}>
                  <Share size={18} color={c.text} />
                  <Text style={styles.actionLabel}>{t('files.sharing_access', 'Sharing & access')}</Text>
                </Pressable>
              ) : null}
              {access.move ? (
                <Pressable style={styles.action} onPress={pick(onMove)}>
                  <FolderInput size={18} color={c.text} />
                  <Text style={styles.actionLabel}>{t('files.move_to', 'Move to…')}</Text>
                </Pressable>
              ) : null}
              {access.duplicate && !isSymlink(target) ? (
                <Pressable style={styles.action} onPress={pick(onDuplicate)}>
                  <Copy size={18} color={c.text} />
                  <Text style={styles.actionLabel}>{t('files.duplicate', 'Duplicate')}</Text>
                </Pressable>
              ) : null}
              {access.rename ? (
                <Pressable style={styles.action} onPress={pick(onRename)}>
                  <CursorText size={18} color={c.text} />
                  <Text style={styles.actionLabel}>{t('files.rename', 'Rename')}</Text>
                </Pressable>
              ) : null}
              {access.delete ? (
                <Pressable style={styles.action} onPress={pick(onDelete)}>
                  <Trash2 size={18} color={c.error} />
                  <Text style={[styles.actionLabel, { color: c.error }]}>{t('files.delete', 'Delete')}</Text>
                </Pressable>
              ) : null}
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

interface PlaceAction {
  key: string;
  label: string;
  icon: AppIcon;
  onPress: () => void;
}

interface PlaceMenu {
  title: string;
  actions: PlaceAction[];
}

/**
 * The actions of a starred folder or a recent file, with a Cancel row. Back
 * and a tap outside close it too. As in ActionsSheet, it closes before the
 * action runs.
 */
function PlaceActionsSheet({ menu, t, onClose }: { menu: PlaceMenu | null; t: Translate; onClose: () => void }) {
  // Centred on a wide window, clear of side insets in landscape.
  const sheetInsets = useSheetInsets();
  const bottomInset = useSheetBottomInset(!!menu);
  const shown = useLastShown(menu);
  const afterDismiss = useRef(createAfterDismissQueue(Platform.OS)).current;
  const c = useColors();
  const styles = React.useMemo(() => makeSheetStyles(c), [c]);
  if (!shown) return null;
  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS} visible={!!menu} transparent animationType="slide" onRequestClose={onClose} onDismiss={afterDismiss.flush}>
      <TouchableWithoutFeedback accessible={false} onPress={onClose}>
        <View style={[styles.backdrop, { paddingLeft: sheetInsets.left, paddingRight: sheetInsets.right }]}>
          <TouchableWithoutFeedback accessible={false}>
            <View style={[styles.sheet, { paddingBottom: spacing.xxl + bottomInset }]}>
              <Text style={styles.sheetTitle} numberOfLines={1}>{shown.title}</Text>
              {shown.actions.map((a) => {
                const Icon = a.icon;
                return (
                  <Pressable
                    key={a.key}
                    style={styles.action}
                    accessibilityRole="button"
                    onPress={() => { onClose(); afterDismiss.run(inThisAccount(a.onPress)); }}
                  >
                    <Icon size={18} color={c.text} />
                    <Text style={styles.actionLabel}>{a.label}</Text>
                  </Pressable>
                );
              })}
              <View style={styles.sheetDivider} />
              <Pressable style={styles.action} accessibilityRole="button" onPress={onClose}>
                <Text style={styles.actionLabel}>{t('files.cancel', 'Cancel')}</Text>
              </Pressable>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

interface FolderPickerSheetProps {
  target: FileRow | null;
  allNodes: FileNode[];
  rootLabel: string;
  t: Translate;
  onClose: () => void;
  onPick: (destinationId: string | null) => void;
}

// "Move to…" destination picker: every own folder except the node itself and
// its descendants (a folder can't be moved into itself), flattened with
// indentation, plus the drive root.
function FolderPickerSheet({ target, allNodes, rootLabel, t, onClose, onPick }: FolderPickerSheetProps) {
  // Centred on a wide window, clear of side insets in landscape.
  const sheetInsets = useSheetInsets();
  const bottomInset = useSheetBottomInset(!!target);
  const c = useColors();
  const styles = React.useMemo(() => makeSheetStyles(c), [c]);
  const options = useMemo(() => {
    if (!target) return [];
    const excluded = new Set<string>([target.id]);
    // Descendants of the moved node.
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of allNodes) {
        if (n.parentId && excluded.has(n.parentId) && !excluded.has(n.id)) {
          excluded.add(n.id);
          grew = true;
        }
      }
    }
    const folders = allNodes.filter((n) => isFolder(n) && !n.isShared && !excluded.has(n.id));
    const byParent = new Map<string | null, FileNode[]>();
    for (const f of folders) {
      const key = f.parentId ?? null;
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key)!.push(f);
    }
    const out: { id: string | null; name: string; depth: number }[] = [{ id: null, name: rootLabel, depth: 0 }];
    const walk = (parentId: string | null, depth: number) => {
      const kids = (byParent.get(parentId) ?? []).sort((a, b) => a.name.localeCompare(b.name));
      for (const k of kids) {
        out.push({ id: k.id, name: k.name, depth });
        walk(k.id, depth + 1);
      }
    };
    walk(null, 1);
    return out;
  }, [target, allNodes, rootLabel]);

  if (!target) return null;
  const currentParent = target.parentId ?? null;
  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS} visible transparent animationType="slide" onRequestClose={onClose}>
      <TouchableWithoutFeedback accessible={false} onPress={onClose}>
        <View style={[styles.backdrop, { paddingLeft: sheetInsets.left, paddingRight: sheetInsets.right }]}>
          <TouchableWithoutFeedback accessible={false}>
            <View style={[styles.sheet, { paddingBottom: spacing.xxl + bottomInset }]}>
              <Text style={styles.sheetTitle} numberOfLines={1}>
                {t('files.move_to', 'Move to…')} · {target.displayName}
              </Text>
              <ScrollView style={{ maxHeight: 360 }} keyboardShouldPersistTaps="handled">
                {options.map((opt) => {
                  const isCurrent = opt.id === currentParent;
                  return (
                    <Pressable
                      key={opt.id ?? '__root__'}
                      style={[styles.action, { paddingLeft: spacing.md + opt.depth * spacing.lg }]}
                      onPress={() => onPick(opt.id)}
                      disabled={isCurrent}
                    >
                      {opt.id === null ? (
                        <Folder size={18} color={c.text} />
                      ) : (
                        <Folder size={18} color={c.calendar.blue} />
                      )}
                      <Text style={[styles.actionLabel, isCurrent && { color: c.textMuted }]} numberOfLines={1}>
                        {opt.name}
                      </Text>
                      {isCurrent ? <Check size={16} color={c.textMuted} /> : null}
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

interface SortSheetProps {
  visible: boolean;
  sortKey: FilesSortKey;
  sortDir: FilesSortDir;
  t: Translate;
  onClose: () => void;
  onChangeKey: (k: FilesSortKey) => void;
  onChangeDir: (d: FilesSortDir) => void;
}

function SortSheet({ visible, sortKey, sortDir, t, onClose, onChangeKey, onChangeDir }: SortSheetProps) {
  // Centred on a wide window, clear of side insets in landscape.
  const sheetInsets = useSheetInsets();
  const bottomInset = useSheetBottomInset(visible);
  const c = useColors();
  const styles = React.useMemo(() => makeSheetStyles(c), [c]);
  if (!visible) return null;
  const keys: FilesSortKey[] = ['name', 'size', 'modified'];
  return (
    <Modal supportedOrientations={MODAL_ORIENTATIONS} visible transparent animationType="slide" onRequestClose={onClose}>
      <TouchableWithoutFeedback accessible={false} onPress={onClose}>
        <View style={[styles.backdrop, { paddingLeft: sheetInsets.left, paddingRight: sheetInsets.right }]}>
          <TouchableWithoutFeedback accessible={false}>
            <View style={[styles.sheet, { paddingBottom: spacing.xxl + bottomInset }]}>
              <Text style={styles.sheetTitle}>{t('files.settings_default_sort', 'Default sort')}</Text>
              {keys.map((k) => (
                <Pressable key={k} style={styles.action} {...radioOptionA11y(sortKey === k)} onPress={() => { onChangeKey(k); onClose(); }}>
                  <Text style={[styles.actionLabel, sortKey === k && { color: c.primary, fontWeight: '600' }]}>
                    {t(`files.${k}`, k)}
                  </Text>
                  {sortKey === k ? <Check size={16} color={c.primary} /> : null}
                </Pressable>
              ))}
              <View style={styles.sheetDivider} />
              {(['asc', 'desc'] as FilesSortDir[]).map((d) => (
                <Pressable key={d} style={styles.action} {...radioOptionA11y(sortDir === d)} onPress={() => { onChangeDir(d); onClose(); }}>
                  {d === 'asc' ? <ArrowUpNarrowWide size={18} color={c.text} /> : <ArrowDownWideNarrow size={18} color={c.text} />}
                  <Text style={[styles.actionLabel, sortDir === d && { color: c.primary, fontWeight: '600' }]}>
                    {d === 'asc'
                      ? t('files.settings_ascending', 'Ascending')
                      : t('files.settings_descending', 'Descending')}
                  </Text>
                  {sortDir === d ? <Check size={16} color={c.primary} /> : null}
                </Pressable>
              ))}
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: c.background,
    },
    splitRow: { flexDirection: 'row' },
    listColumn: { flex: 1 },
    // The rest of the row; the list column gets filesListWidth.
    previewPane: { flex: 1, borderLeftWidth: 1, borderLeftColor: c.border },
    listContent: {
      paddingBottom: 80,
    },
    header: {
      paddingBottom: 4,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.borderLight,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    headerLeft: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    headerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    headerBtn: {
      minWidth: componentSizes.buttonLg,
      minHeight: componentSizes.buttonLg,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.sm,
    },
    headerBtnActive: {
      backgroundColor: c.primaryBg,
    },
    // Same header title as Mail and Contacts (text-lg font-semibold).
    title: {
      ...typography.h3,
      color: c.text,
      flexShrink: 1,
    },
    breadcrumb: {
      marginTop: 2,
      fontSize: typography.caption.fontSize,
      color: c.textMuted,
    },
    toolbarRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      minHeight: 40,
      marginTop: 2,
    },
    toolbarLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    selectAllBtn: {
      width: 28,
      height: 32,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkbox: {
      width: 20,
      height: 20,
      borderRadius: 4,
      borderWidth: 1.5,
      borderColor: c.border,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.background,
    },
    checkboxSelected: {
      backgroundColor: c.primary,
      borderColor: c.primary,
    },
    searchRow: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    searchInput: {
      flex: 1,
      paddingVertical: 4,
      color: c.text,
      fontSize: typography.body.fontSize,
    },
    sortTrigger: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingVertical: 4,
      paddingHorizontal: 4,
    },
    sortTriggerText: {
      fontSize: typography.caption.fontSize,
      fontWeight: '500' as const,
      color: c.text,
    },
    emptyTrashBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingVertical: 4,
      paddingHorizontal: 4,
    },
    emptyTrashText: {
      fontSize: typography.caption.fontSize,
      fontWeight: '500' as const,
      color: c.error,
    },
    fab: {
      position: 'absolute',
      right: spacing.lg,
      bottom: spacing.lg,
      width: componentSizes.fab,
      height: componentSizes.fab,
      borderRadius: radius.full,
      backgroundColor: c.primary,
      alignItems: 'center',
      justifyContent: 'center',
      elevation: 6,
      shadowColor: '#000',
      shadowOpacity: 0.25,
      shadowRadius: 6,
      shadowOffset: { width: 0, height: 3 },
    },
    fabPressed: { opacity: 0.85 },
    selectionBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
      backgroundColor: c.background,
    },
    selectionClearBtn: {
      width: 36,
      height: 36,
      alignItems: 'center',
      justifyContent: 'center',
    },
    selectionCount: {
      ...typography.bodyMedium,
      color: c.text,
      flex: 1,
    },
    selectionPrimaryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      height: 38,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      backgroundColor: c.primary,
    },
    selectionPrimaryText: {
      ...typography.bodyMedium,
      color: c.primaryForeground,
    },
    progressRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.sm,
    },
    progressText: {
      fontSize: typography.caption.fontSize,
      color: c.textMuted,
      marginBottom: 4,
    },
    progressTrack: {
      height: 4,
      borderRadius: 2,
      backgroundColor: c.muted,
      overflow: 'hidden',
    },
    progressBar: {
      height: 4,
      backgroundColor: c.primary,
    },
    progressPercent: {
      fontSize: typography.caption.fontSize,
      color: c.textMuted,
      minWidth: 36,
      textAlign: 'right',
    },
    center: {
      flex: 1,
      justifyContent: 'center',
      alignItems: 'center',
      gap: spacing.sm,
    },
    emptyText: {
      color: c.textMuted,
      fontSize: typography.body.fontSize,
      marginTop: spacing.sm,
    },
    emptyHint: {
      color: c.textMuted,
      fontSize: typography.caption.fontSize,
      textAlign: 'center',
      paddingHorizontal: spacing.lg,
    },
    errorText: {
      color: c.error,
      fontSize: typography.body.fontSize,
      textAlign: 'center',
      paddingHorizontal: spacing.lg,
    },
    retryButton: {
      marginTop: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      backgroundColor: c.primary,
      borderRadius: 8,
    },
    retryText: {
      color: c.primaryForeground,
      fontWeight: '600' as const,
    },
    fileRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      borderBottomWidth: 1,
      borderBottomColor: c.border,
      gap: spacing.sm,
    },
    fileInfo: {
      flex: 1,
    },
    places: {
      paddingTop: spacing.xs,
    },
    placesTitle: {
      fontSize: typography.caption.fontSize,
      fontWeight: '600' as const,
      color: c.textMuted,
      paddingHorizontal: spacing.md,
      paddingTop: spacing.md,
      paddingBottom: spacing.xs,
    },
    placeName: {
      flex: 1,
    },
    fileNameRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    fileName: {
      fontSize: typography.body.fontSize,
      color: c.text,
      flexShrink: 1,
    },
    fileMetaRow: {
      flexDirection: 'row',
      gap: spacing.sm,
      marginTop: 2,
    },
    fileMeta: {
      fontSize: typography.caption.fontSize,
      color: c.textMuted,
    },
    fileMetaShrink: {
      flexShrink: 1,
    },
    rowMore: {
      width: componentSizes.buttonLg,
      height: componentSizes.buttonLg,
      alignItems: 'center',
      justifyContent: 'center',
    },
    gridContent: {
      padding: spacing.sm,
    },
    gridRow: {
      gap: spacing.sm,
    },
    gridItem: {
      alignItems: 'center',
      gap: spacing.xs,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.xs,
      borderRadius: radius.md,
    },
    gridNameRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      maxWidth: '100%',
    },
    gridName: {
      fontSize: typography.caption.fontSize,
      color: c.text,
      textAlign: 'center',
      flexShrink: 1,
    },
    gridMeta: {
      fontSize: typography.small.fontSize,
      color: c.textMuted,
      textAlign: 'center',
    },
  });
}

function makePromptStyles(c: ThemePalette) {
  return StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.5)',
      justifyContent: 'center',
      alignItems: 'center',
      padding: spacing.lg,
    },
    dialog: {
      width: '100%',
      maxWidth: 400,
      backgroundColor: c.background,
      borderRadius: radius.lg,
      padding: spacing.lg,
      gap: spacing.md,
    },
    title: {
      ...typography.h3,
      color: c.text,
    },
    input: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: radius.md,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      color: c.text,
      fontSize: typography.body.fontSize,
      backgroundColor: c.surface,
    },
    row: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: spacing.sm,
    },
    btnGhost: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
    },
    btnGhostText: {
      color: c.textMuted,
      fontWeight: '500' as const,
    },
    btnPrimary: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: c.primary,
    },
    btnPrimaryText: {
      color: c.primaryForeground,
      fontWeight: '600' as const,
    },
  });
}

function makeSheetStyles(c: ThemePalette) {
  return StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.5)',
      justifyContent: 'flex-end',
    },
    sheet: {
      backgroundColor: c.background,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      paddingTop: spacing.md,
      paddingBottom: spacing.xxl,
      paddingHorizontal: spacing.sm,
    },
    sheetTitle: {
      ...typography.h3,
      color: c.text,
      paddingHorizontal: spacing.md,
      marginBottom: 2,
    },
    sheetMeta: {
      fontSize: typography.caption.fontSize,
      color: c.textMuted,
      paddingHorizontal: spacing.md,
      marginBottom: spacing.sm,
    },
    sheetDivider: {
      height: 1,
      backgroundColor: c.border,
      marginVertical: spacing.xs,
    },
    action: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
    },
    actionLabel: {
      fontSize: typography.body.fontSize,
      color: c.text,
      flex: 1,
    },
  });
}
