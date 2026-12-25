/**
 * A small tokenizer for style sheets and style attributes, after the CSS
 * syntax standard (https://drafts.csswg.org/css-syntax/#tokenization), so
 * that comments, strings, escapes and `url(` are read where the browser reads
 * them. Every step moves forward: the time grows with the length of the text.
 */
export type CssTokenType =
  | 'space' | 'comment'
  /** `value` is the text between the quotes. A bad one ends at a line break. */
  | 'string' | 'bad-string'
  /** `url(…)` without quotes; `value` is the address. A bad one holds what an address can't. */
  | 'url' | 'bad-url'
  /** A name with its `(`; `url(` too when a quoted address follows. */
  | 'function'
  | 'ident' | 'at-keyword' | 'hash' | 'number'
  /** Any other single character, brackets included. */
  | 'char';

export interface CssToken {
  type: CssTokenType;
  start: number;
  end: number;
  /** The name, text or address with its escapes decoded; the character itself for `char`. */
  value: string;
}

const SPACE = /[ \t\n\r\f]+/y;
// eslint-disable-next-line no-control-regex
const NAME = /[-\w\0\u0080-\uffff]+/y;
// eslint-disable-next-line no-control-regex
const NAME_START = /[a-zA-Z_\0\u0080-\uffff]/;
const NUMBER = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const ESCAPE = /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|([^\n\r\f])|$)/y;
const LINE_BREAK = /\r\n|[\n\r\f]/y;
const IN_DOUBLE_QUOTES = /[^"\\\n\r\f]+/y;
const IN_SINGLE_QUOTES = /[^'\\\n\r\f]+/y;
// eslint-disable-next-line no-control-regex
const IN_URL = /[^"'()\\ \t\n\r\f\u0001-\u0008\u000b\u000e-\u001f\u007f]+/y;
const IN_BAD_URL = /[^\\)]+/y;

/** What the sticky `pattern` matches at `at`, or null. */
function matchAt(pattern: RegExp, css: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(css);
}

/** The character an escape stands for; one that names none is U+FFFD. */
function escapedCharacter(escape: RegExpExecArray): string {
  if (!escape[1]) return escape[2] ?? '\ufffd';
  const code = parseInt(escape[1], 16);
  if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd';
  return String.fromCodePoint(code);
}

function startsName(css: string, at: number): boolean {
  if (css[at] === '-') return css[at + 1] === '-' || startsName(css.slice(at + 1, at + 3), 0);
  return css[at] === '\\' ? matchAt(ESCAPE, css, at) !== null : NAME_START.test(css[at] ?? '');
}

/** The name at `at`, and where it ends. */
function readName(css: string, at: number): { value: string; end: number } {
  const parts: string[] = [];
  let i = at;
  for (;;) {
    const run = matchAt(NAME, css, i);
    if (run) {
      parts.push(run[0]);
      i += run[0].length;
    }
    const escape = css[i] === '\\' ? matchAt(ESCAPE, css, i) : null;
    if (!escape) return { value: parts.join(''), end: i };
    parts.push(escapedCharacter(escape));
    i += escape[0].length;
  }
}

function readString(css: string, start: number): CssToken {
  const quote = css[start];
  const inside = quote === '"' ? IN_DOUBLE_QUOTES : IN_SINGLE_QUOTES;
  const parts: string[] = [];
  let i = start + 1;
  for (;;) {
    const run = matchAt(inside, css, i);
    if (run) {
      parts.push(run[0]);
      i += run[0].length;
    }
    if (i >= css.length) return { type: 'string', start, end: i, value: parts.join('') };
    if (css[i] === quote) return { type: 'string', start, end: i + 1, value: parts.join('') };
    if (css[i] !== '\\') return { type: 'bad-string', start, end: i, value: parts.join('') };
    const escape = matchAt(ESCAPE, css, i);
    if (escape) {
      // A backslash at the very end stands for nothing.
      if (escape[0].length > 1) parts.push(escapedCharacter(escape));
      i += escape[0].length;
    } else {
      // An escaped line break continues the string.
      i += 1 + matchAt(LINE_BREAK, css, i + 1)![0].length;
    }
  }
}

/** The unquoted `url(` that starts at `start`, its address read from `from`. */
function readUrl(css: string, start: number, from: number): CssToken {
  const parts: string[] = [];
  let i = from + (matchAt(SPACE, css, from)?.[0].length ?? 0);
  for (;;) {
    const run = matchAt(IN_URL, css, i);
    if (run) {
      parts.push(run[0]);
      i += run[0].length;
    }
    const escape = css[i] === '\\' ? matchAt(ESCAPE, css, i) : null;
    if (!escape) break;
    parts.push(escapedCharacter(escape));
    i += escape[0].length;
  }
  const value = parts.join('');
  i += matchAt(SPACE, css, i)?.[0].length ?? 0;
  if (i >= css.length) return { type: 'url', start, end: i, value };
  if (css[i] === ')') return { type: 'url', start, end: i + 1, value };
  for (;;) {
    i += matchAt(IN_BAD_URL, css, i)?.[0].length ?? 0;
    if (i >= css.length) return { type: 'bad-url', start, end: i, value };
    if (css[i] === ')') return { type: 'bad-url', start, end: i + 1, value };
    i += matchAt(ESCAPE, css, i)?.[0].length ?? 1;
  }
}

/** The token that starts at `start`, which has to be inside `css`. */
export function readCssToken(css: string, start: number): CssToken {
  const ch = css[start];
  const space = matchAt(SPACE, css, start);
  if (space) return { type: 'space', start, end: start + space[0].length, value: ' ' };
  if (ch === '/' && css[start + 1] === '*') {
    const close = css.indexOf('*/', start + 2);
    return { type: 'comment', start, end: close < 0 ? css.length : close + 2, value: '' };
  }
  if (ch === '"' || ch === "'") return readString(css, start);
  const number = matchAt(NUMBER, css, start);
  if (number) {
    // A unit belongs to its number: `1url(` is no url(.
    const end = start + number[0].length;
    return { type: 'number', start, end: startsName(css, end) ? readName(css, end).end : end, value: number[0] };
  }
  if (css.startsWith('-->', start)) return { type: 'char', start, end: start + 3, value: '-->' };
  if (startsName(css, start)) {
    const { value, end } = readName(css, start);
    if (css[end] !== '(') return { type: 'ident', start, end, value };
    if (value.toLowerCase() === 'url') {
      const first = end + 1 + (matchAt(SPACE, css, end + 1)?.[0].length ?? 0);
      if (css[first] !== '"' && css[first] !== "'") return readUrl(css, start, end + 1);
    }
    return { type: 'function', start, end: end + 1, value };
  }
  if (ch === '@' && startsName(css, start + 1)) return { type: 'at-keyword', start, ...readName(css, start + 1) };
  if (ch === '#') {
    const name = readName(css, start + 1);
    if (name.end > start + 1) return { type: 'hash', start, ...name };
  }
  if (css.startsWith('<!--', start)) return { type: 'char', start, end: start + 4, value: '<!--' };
  return { type: 'char', start, end: start + 1, value: ch };
}
