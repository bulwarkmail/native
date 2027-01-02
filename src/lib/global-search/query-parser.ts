// Query syntax of "Search everything" (webmail lib/global-search/query-parser.ts):
//
//   in:mail|contacts|calendar|files   scope (also in:trash / in:junk for mail)
//   account:<label|email>             restrict to one login
//   from: to: subject:                mail filters
//   has:attachment                    mail
//   is:unread|read|starred|anything   mail (`anything` includes Trash/Junk)
//   after:YYYY-MM-DD before:YYYY-MM-DD mail + calendar date bounds
//   "quoted phrase"                   kept as a phrase for the server
//
// Everything else - unknown `key:value` pairs and malformed dates included -
// stays free text, so a colon in a normal query never drops words.

import { straightQuotes } from '../search-utils';

export type SearchKind = 'mail' | 'contacts' | 'calendar' | 'files';
export const SEARCH_KINDS: readonly SearchKind[] = ['mail', 'contacts', 'calendar', 'files'];
export type SearchScope = 'all' | SearchKind;

/** The mail filters an operator can set (webmail SearchFilters). */
export interface MailFilters {
  from: string;
  to: string;
  subject: string;
  body: string;
  hasAttachment: boolean | null;
  isUnread: boolean | null;
  isStarred: boolean | null;
  dateAfter: string;
  dateBefore: string;
}

export const DEFAULT_MAIL_FILTERS: MailFilters = {
  from: '', to: '', subject: '', body: '',
  hasAttachment: null, isUnread: null, isStarred: null,
  dateAfter: '', dateBefore: '',
};

export interface ParsedQuery {
  raw: string;
  /** Free text for the server: words and quoted phrases, operators removed. */
  text: string;
  /** Lower-cased words and phrases for local substring matching. */
  terms: string[];
  scope: SearchScope;
  /** `account:` value, lower-cased; matched against the login's label and address. */
  account: string | null;
  mail: MailFilters;
  /** `YYYY-MM-DD` bounds shared by mail and calendar. */
  after: string | null;
  before: string | null;
  /** `in:trash` / `in:junk`: search that folder only. */
  mailboxRole: 'trash' | 'junk' | null;
  /** `is:anything`: Trash and Junk stay in the mail search. */
  includeTrashAndJunk: boolean;
  hasOperators: boolean;
}

const SCOPE_ALIASES: Record<string, SearchScope> = {
  all: 'all', everything: 'all',
  mail: 'mail', email: 'mail', emails: 'mail', messages: 'mail',
  contacts: 'contacts', contact: 'contacts', people: 'contacts',
  calendar: 'calendar', calendars: 'calendar', events: 'calendar', event: 'calendar',
  files: 'files', file: 'files', drive: 'files',
};

const OPERATORS = new Set(['in', 'account', 'from', 'to', 'subject', 'has', 'is', 'after', 'before']);

/** `YYYY-MM-DD` that names a real calendar day. */
export function isValidQueryDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [, y, m, d] = match;
  const date = new Date(Number(y), Number(m) - 1, Number(d));
  return date.getMonth() === Number(m) - 1 && date.getDate() === Number(d);
}

interface Token {
  key: string | null;
  value: string;
  quoted: boolean;
  original: string;
}

// `key:"quoted value"`, `key:value`, `"quoted phrase"`, or a bare word. A
// trailing unmatched quote is tolerated (the user is still typing).
const TOKEN_RE = /([A-Za-z]+):(?:"([^"]*)"?|(\S+))|"([^"]*)"?|(\S+)/g;

function tokenizeQuery(raw: string): Token[] {
  const tokens: Token[] = [];
  for (const match of straightQuotes(raw).matchAll(TOKEN_RE)) {
    const [original, key, quotedValue, bareValue, phrase, word] = match;
    if (key !== undefined) {
      tokens.push({ key: key.toLowerCase(), value: quotedValue ?? bareValue ?? '', quoted: quotedValue !== undefined, original });
    } else if (phrase !== undefined) {
      tokens.push({ key: null, value: phrase, quoted: true, original });
    } else if (word !== undefined) {
      tokens.push({ key: null, value: word, quoted: false, original });
    }
  }
  return tokens;
}

export function parseSearchQuery(raw: string): ParsedQuery {
  const textParts: string[] = [];
  const terms: string[] = [];
  const mail: MailFilters = { ...DEFAULT_MAIL_FILTERS };
  let scope: SearchScope = 'all';
  let account: string | null = null;
  let after: string | null = null;
  let before: string | null = null;
  let mailboxRole: 'trash' | 'junk' | null = null;
  let includeTrashAndJunk = false;
  let hasOperators = false;

  const pushText = (value: string, quoted: boolean) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    textParts.push(quoted ? `"${trimmed}"` : trimmed);
    terms.push(trimmed.toLowerCase());
  };

  for (const token of tokenizeQuery(raw)) {
    if (token.key === null || !OPERATORS.has(token.key)) {
      if (token.key !== null) pushText(token.original, false);
      else pushText(token.value, token.quoted);
      continue;
    }
    const value = token.value.trim();
    const lower = value.toLowerCase();
    let consumed = true;
    switch (token.key) {
      case 'in': {
        const alias = SCOPE_ALIASES[lower];
        if (alias) scope = alias;
        else if (lower === 'trash' || lower === 'bin') { scope = 'mail'; mailboxRole = 'trash'; }
        else if (lower === 'junk' || lower === 'spam') { scope = 'mail'; mailboxRole = 'junk'; }
        else consumed = false;
        break;
      }
      case 'account':
        if (lower) account = lower; else consumed = false;
        break;
      case 'from':
        if (value) mail.from = value; else consumed = false;
        break;
      case 'to':
        if (value) mail.to = value; else consumed = false;
        break;
      case 'subject':
        if (value) mail.subject = value; else consumed = false;
        break;
      case 'has':
        if (lower === 'attachment' || lower === 'attachments' || lower === 'file') mail.hasAttachment = true;
        else consumed = false;
        break;
      case 'is':
        if (lower === 'unread') mail.isUnread = true;
        else if (lower === 'read') mail.isUnread = false;
        else if (lower === 'starred' || lower === 'flagged') mail.isStarred = true;
        else if (lower === 'unstarred') mail.isStarred = false;
        else if (lower === 'anything' || lower === 'any') includeTrashAndJunk = true;
        else consumed = false;
        break;
      case 'after':
        if (isValidQueryDate(value)) { after = value; mail.dateAfter = value; } else consumed = false;
        break;
      case 'before':
        if (isValidQueryDate(value)) { before = value; mail.dateBefore = value; } else consumed = false;
        break;
    }
    if (consumed) hasOperators = true;
    else pushText(token.original, false);
  }

  return {
    raw, text: textParts.join(' '), terms, scope, account, mail, after, before,
    mailboxRole, includeTrashAndJunk, hasOperators,
  };
}

/** Does a login match the `account:` operator (label substring or address prefix)? */
export function accountMatches(pattern: string | null, account: { label: string; email: string; localAccountId: string }): boolean {
  if (!pattern) return true;
  const p = pattern.toLowerCase();
  const email = account.email.toLowerCase();
  const label = account.label.toLowerCase();
  return email === p || email.startsWith(p) || label.includes(p) || account.localAccountId.toLowerCase() === p;
}

/** Local matching: every term is a substring of at least one of the fields. */
export function matchesTerms(terms: string[], fields: Array<string | null | undefined>): boolean {
  if (terms.length === 0) return false;
  const haystack = fields.filter((f): f is string => typeof f === 'string' && f.length > 0).map((f) => f.toLowerCase());
  if (haystack.length === 0) return false;
  return terms.every((term) => haystack.some((field) => field.includes(term)));
}

/** Whether the parsed query has anything the server can be asked for this kind. */
export function hasRemoteQuery(parsed: ParsedQuery, kind: SearchKind): boolean {
  if (parsed.text.trim()) return true;
  if (kind === 'calendar') return Boolean(parsed.after || parsed.before);
  if (kind !== 'mail') return false;
  const { mail } = parsed;
  return Boolean(mail.from || mail.to || mail.subject || mail.body
    || mail.hasAttachment !== null || mail.isUnread !== null || mail.isStarred !== null
    || mail.dateAfter || mail.dateBefore || parsed.mailboxRole);
}
