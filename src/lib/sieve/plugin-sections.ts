/**
 * Sections a plugin adds to the filters script through `# BEGIN <id> (managed by ...)`
 * and `# END <id>`. Mirrors webmail `lib/sieve/plugin-sections.ts`.
 *
 * Kept aside verbatim so the parser never splits an if/elsif chain into loose
 * external rules, written back verbatim on save with the capabilities they use,
 * and removable explicitly when their plugin is gone.
 */
import { lineAt, pastLine, topLevelCommentLines } from './scan';

export interface PluginSection {
  id: string;
  text: string;
  requires: string[];
}

const BEGIN_RE = /^#[ \t]*BEGIN[ \t]+([A-Za-z0-9._-]+)[ \t]+\(managed by [^\r\n]*\)[ \t]*$/;
const END_RE = /^#[ \t]*END[ \t]+([A-Za-z0-9._-]+)[ \t]*$/;

interface Found {
  id: string;
  start: number;
  end: number;
  text: string;
}

function findSections(content: string): Found[] {
  const lines = topLevelCommentLines(content);
  const found: Found[] = [];
  for (let k = 0; k < lines.length; k++) {
    const start = lines[k];
    const begin = BEGIN_RE.exec(lineAt(content, start));
    if (!begin || content.indexOf('\n', start) === -1) continue;
    const id = begin[1];
    let j = k + 1;
    while (j < lines.length && END_RE.exec(lineAt(content, lines[j]))?.[1] !== id) j++;
    if (j === lines.length) continue;
    const endLine = lines[j];
    const end = pastLine(content, endLine);
    found.push({ id, start, end, text: content.slice(start, endLine) + lineAt(content, endLine) });
    k = j;
  }
  return found;
}

const CAPABILITY_USES: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:setflag|addflag|removeflag|hasflag)\b|:flags\b/, 'imap4flags'],
  [/\bfileinto\b/, 'fileinto'],
  [/:create\b|\bmailboxexists\b/, 'mailbox'],
  [/:mailboxid\b/, 'mailboxid'],
  [/:specialuse\b|\bspecialuse_exists\b/, 'special-use'],
  [/:copy\b/, 'copy'],
  [/\breject\b/, 'reject'],
  [/\bereject\b/, 'ereject'],
  [/\bvacation\b/, 'vacation'],
  [/\benvelope\b/, 'envelope'],
  [/\bbody\b/, 'body'],
  [/:regex\b/, 'regex'],
  [/:(?:value|count)\b/, 'relational'],
  [/\b(?:currentdate|date)\b/, 'date'],
  [/(?:^|[;{}]\s*)set\b|\bstring\b/m, 'variables'],
  [/\binclude\b/, 'include'],
  [/\bnotify\b|\bvalid_notify_method\b/, 'enotify'],
  [/\bduplicate\b/, 'duplicate'],
  [/\b(?:addheader|deleteheader)\b/, 'editheader'],
  [/:(?:mime|anychild)\b/, 'mime'],
  [/\bspamtest\b/, 'spamtest'],
  [/\bvirustest\b/, 'virustest'],
  [/\bihave\b/, 'ihave'],
];

export function sectionRequires(text: string): string[] {
  const structural = text
    .replace(/^text:[ \t]*\r?\n[\s\S]*?^\.\r?$/gm, '""')
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/#[^\r\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const found: string[] = [];
  for (const [re, capability] of CAPABILITY_USES) {
    if (re.test(structural) && !found.includes(capability)) found.push(capability);
  }
  if (/\$\{[^}]+\}/.test(text) && !found.includes('variables')) found.push('variables');
  return found;
}

export function extractPluginSections(content: string): { cleaned: string; sections: PluginSection[] } {
  const sections: PluginSection[] = [];
  let cleaned = '';
  let cursor = 0;
  for (const found of findSections(content)) {
    cleaned += content.slice(cursor, found.start);
    cursor = found.end;
    sections.push({ id: found.id, text: found.text, requires: sectionRequires(found.text) });
  }
  return { cleaned: cleaned + content.slice(cursor), sections };
}
