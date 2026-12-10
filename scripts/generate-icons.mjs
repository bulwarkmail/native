// Writes every Tabler glyph the app draws, from Tabler's outline path data:
//
// - src/components/icons/index.ts: the icon components screens import, under
//   the names the app used when it was on Lucide (`{ Mail, Trash2 }`).
// - src/widgets/glyphs.ts: the same glyphs as SVG markup for the home-screen
//   widgets, which rasterise SVG strings.
// - src/lib/html-glyphs.ts: SVG markup for pages the app renders in a WebView
//   (the composer, the reader, the file preview).
// - android/app/src/main/res/drawable/ic_action_*.xml: the notification
//   action icons a watch shows.
//
//   node scripts/generate-icons.mjs [path/to/@tabler/icons/tabler-nodes-outline.json]
//
// The app draws the Tabler version the webmail pins (TABLER_VERSION), so both
// apps show the same glyph for the same name. The default path is the webmail
// checkout this repo usually sits in (repos/react-native inside jmap-webmail).
// Add a line to a map to make a new glyph available; never paste path data.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The @tabler/icons version the webmail pins (its package.json). */
export const TABLER_VERSION = '3.52.0';

// App name -> Tabler outline name. Where the webmail (components/icons) maps
// the same name, this uses its choice.
export const MAP = {
  Accessibility: 'accessible',
  AdjustmentsHorizontal: 'adjustments-horizontal',
  AlarmSnooze: 'alarm-snooze',
  AlertCircle: 'alert-circle',
  AlertTriangle: 'alert-triangle',
  AlignCenter: 'align-center',
  AlignLeft: 'align-left',
  AlignRight: 'align-right',
  Archive: 'archive',
  ArrowDown: 'arrow-down',
  ArrowDownWideNarrow: 'sort-descending',
  ArrowLeft: 'arrow-left',
  ArrowRight: 'arrow-right',
  ArrowUp: 'arrow-up',
  ArrowUpDown: 'arrows-sort',
  ArrowUpNarrowWide: 'sort-ascending',
  Ban: 'ban',
  Baseline: 'baseline',
  Bed: 'bed',
  Bell: 'bell',
  BellOff: 'bell-off',
  Bold: 'bold',
  Book: 'book-2',
  BookOpen: 'book',
  BookUser: 'address-book',
  Building: 'building',
  Bus: 'bus',
  Cake: 'cake',
  Calendar: 'calendar',
  CalendarCheck: 'calendar-check',
  CalendarClock: 'calendar-clock',
  CalendarDue: 'calendar-due',
  CalendarEvent: 'calendar-event',
  CalendarPlus: 'calendar-plus',
  CalendarX: 'calendar-x',
  Camera: 'camera',
  Car: 'car',
  Certificate: 'certificate',
  Check: 'check',
  CheckCheck: 'checks',
  CheckCircle: 'circle-check',
  CheckCircle2: 'circle-check',
  CheckSquare: 'square-check',
  ChevronDown: 'chevron-down',
  ChevronLeft: 'chevron-left',
  ChevronRight: 'chevron-right',
  ChevronUp: 'chevron-up',
  CircleArrowUp: 'circle-arrow-up',
  CircleDashed: 'circle-dashed',
  Clipboard: 'clipboard',
  Clock: 'clock',
  CloudDownload: 'cloud-download',
  CloudOff: 'cloud-off',
  CloudUpload: 'cloud-upload',
  Code: 'code',
  ColorSwatch: 'color-swatch',
  Columns1: 'columns-1',
  Columns3: 'columns-3',
  Copy: 'copy',
  CopyPlus: 'copy-plus',
  CursorText: 'cursor-text',
  Database: 'database',
  Download: 'download',
  Edit2: 'pencil',
  ExternalLink: 'external-link',
  Eye: 'eye',
  EyeOff: 'eye-off',
  File: 'file',
  FileArchive: 'file-zip',
  FileAudio: 'file-music',
  FileCode: 'file-code',
  FileCode2: 'file-code-2',
  FileImage: 'photo',
  FilePencil: 'file-pencil',
  FileSpreadsheet: 'file-spreadsheet',
  FileSymlink: 'file-symlink',
  FileText: 'file-text',
  FileVideo: 'movie',
  Filter: 'filter',
  FilterCog: 'filter-cog',
  FishHook: 'fish-hook',
  Flag: 'flag',
  FlaskConical: 'flask',
  Folder: 'folder',
  FolderInput: 'folder-down',
  FolderOpen: 'folder-open',
  FolderPlus: 'folder-plus',
  Forward: 'arrow-forward-up',
  Globe: 'world',
  Grid3x3: 'grid-dots',
  GripVertical: 'grip-vertical',
  HandStop: 'hand-stop',
  Heading1: 'h-1',
  Heading2: 'h-2',
  Heart: 'heart',
  HelpCircle: 'help-circle',
  Highlighter: 'highlight',
  History: 'history',
  Id: 'id',
  Image: 'photo',
  Import: 'file-import',
  Inbox: 'inbox',
  Info: 'info-circle',
  Italic: 'italic',
  Key: 'key',
  KeyRound: 'key',
  Label: 'label',
  LabelImportant: 'label-important',
  Languages: 'language',
  Layout: 'layout',
  LayoutGrid: 'layout-grid',
  LayoutList: 'layout-list',
  LayoutTemplate: 'template',
  License: 'license',
  Link2: 'link',
  Link2Off: 'unlink',
  List: 'list',
  ListChecks: 'list-check',
  ListOrdered: 'list-numbers',
  Lock: 'lock',
  LockOpen: 'lock-open',
  LogOut: 'logout',
  Mail: 'mail',
  MailCheck: 'mail-check',
  MailForward: 'mail-forward',
  MailMinus: 'mail-minus',
  MailOpen: 'mail-opened',
  MailUp: 'mail-up',
  MapPin: 'map-pin',
  Maximize2: 'maximize',
  Menu: 'menu-2',
  MessageSquare: 'message',
  Minus: 'minus',
  Moon: 'moon',
  MoreVertical: 'dots-vertical',
  MoveVertical: 'arrows-vertical',
  Notebook: 'notebook',
  Package: 'package',
  Palette: 'palette',
  Palmtree: 'beach',
  PanelRight: 'layout-sidebar-right',
  Paperclip: 'paperclip',
  Password: 'password',
  PenSquare: 'edit',
  Pencil: 'pencil',
  Phone: 'phone',
  Pin: 'pinned',
  PinOff: 'pinned-off',
  Plane: 'plane',
  PlugConnected: 'plug-connected',
  Plus: 'plus',
  QrCode: 'qrcode',
  Quote: 'quote',
  Redo2: 'arrow-forward',
  RefreshCw: 'refresh',
  RemoveFormatting: 'clear-formatting',
  Repeat: 'repeat',
  Reply: 'arrow-back-up',
  ReplyAll: 'arrow-back-up-double',
  Restaurant: 'tools-kitchen-2',
  Restore: 'restore',
  RosetteDiscountCheck: 'rosette-discount-check',
  RotateCcw: 'rotate',
  Rss: 'rss',
  Save: 'device-floppy',
  Search: 'search',
  Send: 'send',
  Server: 'server',
  Settings: 'settings',
  Share: 'share',
  Share2: 'share-2',
  Shield: 'shield',
  ShieldAlert: 'shield-exclamation',
  ShieldCheck: 'shield-check',
  ShoppingBag: 'shopping-bag',
  Shuffle: 'arrows-shuffle',
  Smartphone: 'device-mobile',
  Square: 'square',
  SquareCheck: 'square-check',
  SquarePen: 'edit',
  Stack2: 'stack-2',
  Star: 'star',
  StickyNote: 'note',
  Strikethrough: 'strikethrough',
  Sun: 'sun',
  Table: 'table',
  Tag: 'tag',
  Ticket: 'ticket',
  Tool: 'tool',
  Train: 'train',
  Trash2: 'trash',
  TrashX: 'trash-x',
  Truck: 'truck',
  Type: 'typography',
  Underline: 'underline',
  Undo2: 'arrow-back',
  Upload: 'upload',
  User: 'user',
  UserCheck: 'user-check',
  UserCircle: 'user-circle',
  UserMinus: 'user-minus',
  UserPlus: 'user-plus',
  UserRound: 'user',
  UserRoundPlus: 'user-plus',
  Users: 'users',
  UsersPlus: 'users-plus',
  Video: 'video',
  X: 'x',
};

// Widget name -> Tabler outline name (src/widgets/glyphs.ts).
export const WIDGET_OUTLINE = {
  mail: 'mail',
  inbox: 'inbox',
  send: 'send',
  file: 'file',
  filePencil: 'file-pencil',
  fileText: 'file-text',
  fileSpreadsheet: 'file-spreadsheet',
  presentation: 'presentation',
  photo: 'photo',
  folder: 'folder',
  calendarClock: 'calendar-clock',
  calendar: 'calendar',
  calendarEvent: 'calendar-event',
  calendarDue: 'calendar-due',
  archive: 'archive',
  trash: 'trash',
  alertCircle: 'alert-circle',
  shieldExclamation: 'shield-exclamation',
  search: 'search',
  edit: 'edit',
  addressBook: 'address-book',
  server: 'server',
  paperclip: 'paperclip',
  star: 'star',
  message: 'message',
  mapPin: 'map-pin',
  video: 'video',
  clock: 'clock',
  check: 'check',
  plus: 'plus',
  chevronLeft: 'chevron-left',
  chevronRight: 'chevron-right',
  users: 'users',
  lock: 'lock',
  cake: 'cake',
  beach: 'beach',
  reply: 'arrow-back-up',
  listCheck: 'list-check',
  upload: 'upload',
  refresh: 'refresh',
  tag: 'tag',
};

// Widget name -> Tabler filled name, for a state (starred, a tag in its colour).
export const WIDGET_FILLED = {
  star: 'star',
  tag: 'tag',
};

// Name -> Tabler outline name for SVG markup inside WebView pages.
export const HTML_OUTLINE = {
  dots: 'dots',
  'file-music': 'file-music',
};

// Notification action drawable -> Tabler outline name.
export const ANDROID_DRAWABLES = {
  ic_action_archive: 'archive',
  ic_action_delete: 'trash',
  ic_action_mark_read: 'mail-opened',
};

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Path data of each glyph in `map`, by Tabler name; throws on a missing glyph or a non-path node. */
function glyphs(nodes, map, kind) {
  const out = new Map();
  const missing = [];
  for (const [appName, tabler] of Object.entries(map)) {
    const icon = nodes[tabler];
    if (!icon) { missing.push(`${appName} -> ${tabler}`); continue; }
    out.set(tabler, icon.map(([tag, attrs]) => {
      if (tag !== 'path') throw new Error(`${kind} ${tabler}: unexpected <${tag}>`);
      return attrs.d;
    }));
  }
  if (missing.length) throw new Error(`Not in Tabler ${kind}: ${missing.join(', ')}`);
  return out;
}

const markup = (paths) => paths.map((d) => `<path d="${d}"/>`).join('');

function header(version) {
  return [
    `// Generated by scripts/generate-icons.mjs from @tabler/icons ${version} (MIT).`,
    '// Do not edit by hand: add the glyph to a map in the script and run it.',
    '',
  ];
}

function writeIcons(outline, version) {
  const g = glyphs(outline, MAP, 'outline');
  const lines = [
    ...header(version),
    "import { makeIcon } from './icon';",
    '',
    "export type { AppIcon, IconProps } from './icon';",
    '',
    `export const TABLER_VERSION = '${version}';`,
    '',
    'const G = {',
    ...[...g.keys()].sort().map((k) => `  '${k}': ${JSON.stringify(g.get(k))},`),
    '} as const;',
    '',
    ...Object.entries(MAP).map(([a, t]) => `export const ${a} = makeIcon('${a}', G['${t}']);`),
    '',
  ];
  writeFileSync(join(ROOT, 'src', 'components', 'icons', 'index.ts'), lines.join('\n'));
  return `${Object.keys(MAP).length} names, ${g.size} glyphs`;
}

function writeWidgets(outline, filled, version) {
  const o = glyphs(outline, WIDGET_OUTLINE, 'outline');
  const f = glyphs(filled, WIDGET_FILLED, 'filled');
  const entries = (map, g) => Object.entries(map).map(([k, t]) => `  ${k}: '${markup(g.get(t))}',`);
  const lines = [
    ...header(version),
    'export const OUTLINE = {',
    ...entries(WIDGET_OUTLINE, o),
    '} as const;',
    '',
    'export const FILLED = {',
    ...entries(WIDGET_FILLED, f),
    '} as const;',
    '',
  ];
  writeFileSync(join(ROOT, 'src', 'widgets', 'glyphs.ts'), lines.join('\n'));
  return `${Object.keys(WIDGET_OUTLINE).length} widget glyphs`;
}

function writeHtml(outline, version) {
  const g = glyphs(outline, HTML_OUTLINE, 'outline');
  const lines = [
    ...header(version),
    'export const HTML_GLYPHS = {',
    ...Object.entries(HTML_OUTLINE).map(([k, t]) => `  '${k}': '${markup(g.get(t))}',`),
    '} as const;',
    '',
    '/** A Tabler outline glyph as an inline <svg>, stroke 2 in the current text colour. */',
    'export function htmlIcon(name: keyof typeof HTML_GLYPHS, size: number): string {',
    '  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" `',
    '    + `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${HTML_GLYPHS[name]}</svg>`;',
    '}',
    '',
  ];
  writeFileSync(join(ROOT, 'src', 'lib', 'html-glyphs.ts'), lines.join('\n'));
}

function writeDrawables(outline, version) {
  const g = glyphs(outline, ANDROID_DRAWABLES, 'outline');
  for (const [file, tabler] of Object.entries(ANDROID_DRAWABLES)) {
    const paths = g.get(tabler).map((d) => [
      '    <path',
      '        android:strokeColor="#FFFFFFFF"',
      '        android:strokeWidth="2"',
      '        android:strokeLineCap="round"',
      '        android:strokeLineJoin="round"',
      `        android:pathData="${d}" />`,
    ].join('\n'));
    const xml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      `<!-- Generated by scripts/generate-icons.mjs from @tabler/icons ${version} (MIT): ${tabler}.`,
      '     Notification action icon: a phone shows the action\'s label, a watch shows this. -->',
      '<vector xmlns:android="http://schemas.android.com/apk/res/android"',
      '    android:width="24dp"',
      '    android:height="24dp"',
      '    android:viewportWidth="24"',
      '    android:viewportHeight="24">',
      ...paths,
      '</vector>',
      '',
    ].join('\n');
    writeFileSync(join(ROOT, 'android', 'app', 'src', 'main', 'res', 'drawable', `${file}.xml`), xml);
  }
}

function main() {
  const source = process.argv[2]
    ?? join(ROOT, '..', '..', 'node_modules', '@tabler', 'icons', 'tabler-nodes-outline.json');
  const dir = dirname(source);
  const { version } = readJson(join(dir, 'package.json'));
  if (version !== TABLER_VERSION) {
    throw new Error(
      `${source} is @tabler/icons ${version}; the app draws ${TABLER_VERSION}, the version the webmail pins. `
      + 'Point the script at the webmail\'s node_modules, or change TABLER_VERSION together with the webmail.',
    );
  }
  const outline = readJson(source);
  const filled = readJson(join(dir, 'tabler-nodes-filled.json'));
  console.log(writeIcons(outline, version));
  console.log(writeWidgets(outline, filled, version));
  writeHtml(outline, version);
  writeDrawables(outline, version);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
