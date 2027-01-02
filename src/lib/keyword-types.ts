import type { TagColorName } from '../theme/data-palettes';

export const STORAGE_KEY = 'webmail:keywords:v1';
export const NESTED_STORAGE_KEY = 'webmail:keywords:nested:v1';
export const MOVED_STORAGE_KEY = 'webmail:keywords:moved:v1';

export type KeywordColor = TagColorName;

/**
 * Whether a tag shows in the sidebar always, only while it has unread mail,
 * or never (webmail KeywordVisibility).
 */
export type KeywordVisibility = 'show' | 'hide' | 'unread';

export interface KeywordDef {
  /** JMAP keyword suffix, `$label:<id>`; `parent/child` when nested. */
  id: string;
  label: string;
  color: KeywordColor;
  /** Absent on tags stored before this was configurable: shown. */
  visibility?: KeywordVisibility;
}

// Same ids/labels/colours as the webmail's DEFAULT_KEYWORDS
// (stores/settings-keywords.ts): the default tags are named after their colour,
// so a message tagged `$label:blue` on one client is the same tag on the other.
export const DEFAULT_KEYWORDS: KeywordDef[] = [
  { id: 'red',    label: 'Red',    color: 'red' },
  { id: 'orange', label: 'Orange', color: 'orange' },
  { id: 'yellow', label: 'Yellow', color: 'yellow' },
  { id: 'green',  label: 'Green',  color: 'green' },
  { id: 'blue',   label: 'Blue',   color: 'blue' },
  { id: 'purple', label: 'Purple', color: 'purple' },
  { id: 'pink',   label: 'Pink',   color: 'pink' },
];

/** The colour a tag falls back to when its definition is gone. */
export const FALLBACK_KEYWORD_COLOR: KeywordColor = 'gray';

/** JMAP keyword token used on emails for a given keyword id. */
export function keywordToken(id: string): string {
  return `$label:${id}`;
}

/** A group account's shared tags (lib/shared-tags.ts), as last read. */
export interface SharedTagsEntry {
  /** Server and user that read them: account ids repeat across servers. */
  login: string;
  tags: KeywordDef[];
  loadedAt: number;
}

export function sameTags(a: readonly KeywordDef[], b: readonly KeywordDef[]): boolean {
  return a.length === b.length
    && a.every((t, i) => t.id === b[i].id && t.label === b[i].label && t.color === b[i].color && t.visibility === b[i].visibility);
}
