// Safe HTML shaping for email bodies rendered inside a sandboxed WebView.
//
// Layered defenses (in order of importance):
//   1. The WebView runs the content with a strict Content-Security-Policy
//      meta (default-src 'none'), so external resources are blocked by the
//      engine itself unless the policy allows them. This is the primary
//      boundary.
//   2. `onShouldStartLoadWithRequest` sees every navigation
//      (`WEBVIEW_ORIGIN_WHITELIST` in lib/webview-navigation) and refuses all
//      but the initial about:blank doc - links are opened in the OS browser /
//      composer only through its checks.
//   3. This module pre-strips known-dangerous tags and on* attributes so the
//      rendered DOM is also clean. It is here as belt-and-suspenders, not
//      the primary defense. It reads tags the way the browser's tokenizer
//      does, in one pass over the message, and the page CSP is
//      `script-src 'none'` (the bridge scripts are injected by the WebView,
//      which CSP doesn't govern), so an inline handler that slipped through
//      would still not run.
//
// Tag/attribute lists mirror `lib/email-sanitization.ts` from the webmail.
// `<style>` is kept on purpose: the WebView is an isolated document, so the
// email's own stylesheet can't leak into the app, and stripping it destroyed
// class-based colours (native #46/#49). When external content is blocked the
// sheet is scrubbed of url()/@import/@font-face references instead.

import { DARK_PENDING_CLASS, emailColorScheme, emailDarkCanvas, emailDarkModeCss, resolveColorSchemeMedia } from './email-dark-mode';
import { mailFontStack, readingFontFaceCss, type AppFont } from '../theme/reading-fonts';
import { decodeCharacterReferences } from './structured-mail/html-parser';
import { MEASURE_RELEASED_ATTR, READING_MEASURE, type ReadingColumn } from './mail-reading';
import { splitTextLinks } from './linkify-text';

// Dropped as tags only: what stands between them is part of the message (a
// newsletter wrapped in a <form>, a <button> inside a link).
const FORBIDDEN_TAGS = new Set([
  'object', 'embed', 'form', 'input', 'button', 'select', 'option',
  'meta', 'link', 'base', 'frame',
]);

// Dropped together with everything up to their end tag: scripts, foreign
// content and frames. `noscript` flips parsing modes when JS is enabled,
// `xmp`/`plaintext`/`listing` switch the parser into raw-text mode and can
// stash code that re-emerges after later transforms.
const FORBIDDEN_ELEMENTS = new Set([
  'script', 'iframe', 'textarea', 'svg', 'math',
  'frameset', 'applet', 'portal',
  'noscript', 'noembed', 'noframes', 'xmp', 'plaintext', 'listing',
  'template', 'slot', 'shadow',
]);

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(str: string): string {
  return str.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);
}

/**
 * 1x1 transparent GIF used to replace a blocked external <img> so the layout
 * doesn't reflow to a broken-image icon. The real URL is stashed in
 * `data-blocked-src`.
 */
export const TRANSPARENT_BLOCKED_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/** Raster image types that stay allowed as a data: URI (mirrors the webmail allowlist). */
const RASTER_IMAGE_DATA_URI =
  /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)[;,]/i;

// ─── Tag tokenizer ───────────────────────────────────────────────────────
//
// The attribute passes read markup the way the browser's HTML tokenizer does
// (WHATWG HTML §13.2.5), not with a tag regex. A regex that disagrees with
// the browser about where a tag or an attribute starts is a bypass: the old
// one wanted whitespace before `on*`, so `<img src="x"/onerror=…>` kept its
// handler, and a stray quote could hide a whole tag from it. Every tag is
// rebuilt in one canonical form (`name="value"`, no stray quotes), comments
// and bogus comments are dropped, and a `<` that starts no tag is written as
// `&lt;`, so later passes and the WebView see the same tags this one did.

interface ParsedAttr {
  name: string;
  /** Raw value (character references intact), or null for a boolean attribute. */
  value: string | null;
}

interface ParsedTag {
  /** Tag name as written. */
  name: string;
  attrs: ParsedAttr[];
  selfClosing: boolean;
  /** Index just past the closing `>`. */
  end: number;
}

function isHtmlSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r';
}

function isAsciiAlpha(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0) | 0x20;
  return code >= 97 && code <= 122;
}

/** The browser lowercases tag and attribute names in ASCII only. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/**
 * Read a start or end tag whose name begins at `i`. Returns null when the
 * input ends inside the tag: the browser drops such a tag and everything
 * after it.
 */
function readTag(html: string, i: number): ParsedTag | null {
  const n = html.length;
  let j = i;
  while (j < n && !isHtmlSpace(html[j]) && html[j] !== '/' && html[j] !== '>') j++;
  const name = html.slice(i, j);
  const attrs: ParsedAttr[] = [];
  while (j < n) {
    const ch = html[j];
    if (isHtmlSpace(ch)) { j++; continue; }
    if (ch === '>') return { name, attrs, selfClosing: false, end: j + 1 };
    if (ch === '/') {
      // A slash only self-closes right before `>`; anywhere else it just
      // separates attributes, which is what `<img/onerror=…>` relies on.
      j++;
      if (html[j] === '>') return { name, attrs, selfClosing: true, end: j + 1 };
      continue;
    }
    // Attribute name. Its first character may be `=`; after that it runs to
    // whitespace, `/`, `>` or `=`. Quotes and `<` are part of the name.
    const start = j;
    j++;
    while (j < n && !isHtmlSpace(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') j++;
    const attrName = html.slice(start, j);
    while (j < n && isHtmlSpace(html[j])) j++;
    if (html[j] !== '=') {
      attrs.push({ name: attrName, value: null });
      continue;
    }
    j++;
    while (j < n && isHtmlSpace(html[j])) j++;
    if (j >= n) return null;
    const q = html[j];
    if (q === '"' || q === "'") {
      const close = html.indexOf(q, j + 1);
      if (close < 0) return null;
      attrs.push({ name: attrName, value: html.slice(j + 1, close) });
      j = close + 1;
    } else if (q === '>') {
      attrs.push({ name: attrName, value: '' });
    } else {
      const s = j;
      while (j < n && !isHtmlSpace(html[j]) && html[j] !== '>') j++;
      attrs.push({ name: attrName, value: html.slice(s, j) });
    }
  }
  return null;
}

// Elements whose content the tokenizer reads as text up to their end tag.
// Only `style` and `title` survive the sanitiser; the rest are listed so a
// forbidden one is dropped together with its content.
const RAW_TEXT_TAGS = new Set([
  'style', 'title', 'script', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript',
]);

/**
 * Kept raw text with every `</` written so that no parser reads an end tag
 * in it. Here only `</style` ends a sheet, but the sanitised markup is also
 * embedded elsewhere: the composer seeds its editor with it inside an
 * inline script, where a `</script` in a quoted sheet ended the script. In
 * CSS `\/` is the same `/`; a title's text is RCDATA, where `&lt;` is `<`.
 * The `<!--` Outlook and Word open their sheets with means nothing to CSS
 * and goes, so nothing after the sheet can be taken for its comment.
 */
function closeProofRawText(tag: string, text: string): string {
  if (tag === 'style') return text.replace(/<!--/g, ' ').replace(/<\//g, '<\\/');
  if (tag === 'title') return text.replace(/</g, '&lt;');
  return text;
}

// Tag and attribute names written in a form that every later pass reads the same way.
const SAFE_TAG_NAME = /^[a-zA-Z][-a-zA-Z0-9_:.]*$/;
const SAFE_ATTR_NAME = /^[a-zA-Z_:][-a-zA-Z0-9_:.]*$/;

function serializeAttrs(attrs: ParsedAttr[]): string {
  return attrs
    .map((a) => (a.value === null ? a.name : `${a.name}="${a.value.replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`))
    .join(' ');
}

function serializeTag(name: string, attrs: ParsedAttr[], selfClosing: boolean): string {
  const body = serializeAttrs(attrs);
  return `<${name}${body ? ' ' + body : ''}${selfClosing ? ' /' : ''}>`;
}

const endTagSource = (tag: string) => `</${tag}[\\t\\n\\f\\r />]`;

/** Finds ends ahead in a document without scanning any part of it again and again. */
function endFinder(html: string) {
  const lastCommentEnd = Math.max(html.lastIndexOf('-->'), html.lastIndexOf('--!>'));
  const unclosed = new Set<string>();

  /** Index past the comment that starts at `lt`, or -1 when nothing ends it. */
  const commentEnd = (lt: number): number => {
    // A comment ends at `-->` or `--!>`; `<!-->` and `<!--->` end at once.
    const k = lt + 4;
    if (html[k] === '>') return k + 1;
    if (html.startsWith('->', k)) return k + 2;
    if (k > lastCommentEnd) return -1;
    const close = /--!?>/g;
    close.lastIndex = k;
    return close.exec(html) ? close.lastIndex : -1;
  };

  /** Index of the end tag of a `tag` element whose content starts at `from`, or -1. */
  const elementEnd = (tag: string, from: number): number => {
    if (unclosed.has(tag)) return -1;
    // An end tag inside a comment doesn't count, except in raw text, which has no comments.
    const next = new RegExp(RAW_TEXT_TAGS.has(tag) ? endTagSource(tag) : `<!--|${endTagSource(tag)}`, 'gi');
    next.lastIndex = from;
    for (let m = next.exec(html); m; m = next.exec(html)) {
      if (m[0] !== '<!--') return m.index;
      const end = commentEnd(m.index);
      if (end >= 0) next.lastIndex = end;
    }
    unclosed.add(tag);
    return -1;
  };

  return { commentEnd, elementEnd };
}

/**
 * Tokenize `html` and rebuild every start tag through `fn`, which gets the
 * ASCII-lowercased tag name and the attributes (first of each name only, as
 * the browser keeps them) and returns the list to write, `null` to keep the
 * attributes unchanged, `false` to drop the tag (and the text of a raw-text
 * element), or `'element'` to drop it
 * with everything up to its end tag (the tag alone when it has none: the rest
 * of the message still counts). End tags are written without attributes;
 * comments, doctypes and bogus comments are dropped.
 * `rawText`, when given, rewrites the text of each kept raw-text element
 * (a `<style>` sheet): the tokenizer knows where an element really starts,
 * which a regex over the markup doesn't (it found `<style>` inside an
 * attribute value).
 */
function rewriteTags(
  html: string,
  fn: (tag: string, attrs: ParsedAttr[]) => ParsedAttr[] | null | false | 'element',
  rawText?: (tag: string, text: string) => string,
): string {
  const n = html.length;
  const { commentEnd, elementEnd } = endFinder(html);
  let out = '';
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    const next = html[lt + 1];

    if (isAsciiAlpha(next)) {
      const tag = readTag(html, lt + 1);
      if (!tag) break;
      const lower = asciiLower(tag.name);
      const seen = new Set<string>();
      const attrs = tag.attrs.filter((a) => {
        const key = asciiLower(a.name);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      const result = fn(lower, attrs);
      i = tag.end;
      if (result === 'element') {
        // Only svg and math tags close themselves with a slash; HTML ignores it.
        const selfClosed = tag.selfClosing && (lower === 'svg' || lower === 'math');
        const end = selfClosed ? -1 : elementEnd(lower, i);
        if (end >= 0) i = end;
        continue;
      }
      if (result === false) {
        // The text of a raw-text element goes with its tag.
        const end = RAW_TEXT_TAGS.has(lower) ? elementEnd(lower, i) : i;
        i = end < 0 ? n : end;
        continue;
      }
      out += serializeTag(tag.name, result ?? attrs, tag.selfClosing);
      if (RAW_TEXT_TAGS.has(lower)) {
        // Copy the element's text verbatim up to its end tag, which the loop
        // then reads as a tag. One left open, or whose end tag never ends,
        // ends with the document.
        const end = elementEnd(lower, i);
        const text = html.slice(i, end < 0 ? n : end);
        out += closeProofRawText(lower, rawText ? rawText(lower, text) : text);
        if (end < 0 || !readTag(html, end + 2)) {
          out += `</${tag.name}>`;
          break;
        }
        i = end;
      }
      continue;
    }

    if (next === '/') {
      const after = html[lt + 2];
      if (isAsciiAlpha(after)) {
        const tag = readTag(html, lt + 2);
        if (!tag) break;
        const result = fn(asciiLower(tag.name), []);
        if (result !== false && result !== 'element') out += `</${tag.name}>`;
        i = tag.end;
        continue;
      }
      if (after === '>') {
        i = lt + 3;
        continue;
      }
      if (after === undefined) {
        out += '&lt;/';
        break;
      }
      // Bogus comment up to the next `>`.
      const gt = html.indexOf('>', lt + 2);
      i = gt < 0 ? n : gt + 1;
      continue;
    }

    if (next === '!') {
      if (html.startsWith('<!--', lt)) {
        const end = commentEnd(lt);
        i = end < 0 ? n : end;
        continue;
      }
      // Doctype, CDATA outside foreign content and other bogus comments all
      // end at the first `>`.
      const gt = html.indexOf('>', lt + 2);
      i = gt < 0 ? n : gt + 1;
      continue;
    }

    if (next === '?') {
      const gt = html.indexOf('>', lt + 2);
      i = gt < 0 ? n : gt + 1;
      continue;
    }

    // A `<` that starts no tag is text.
    out += '&lt;';
    i = lt + 1;
  }
  return out;
}

/** Rebuild every start tag through `fn`, which may edit its attribute list. */
function mapTags(
  html: string,
  fn: (tag: string, attrs: ParsedAttr[]) => ParsedAttr[] | null,
  rawText?: (tag: string, text: string) => string,
): string {
  return rewriteTags(html, fn, rawText);
}

// `on*` handlers, and the rarer `formmethod`, `srcdoc`, `ping` families that
// have a side-channel. `contenteditable` (left in by newsletter editors such
// as Sendy's) makes the body editable: a tap then places a caret instead of
// following a link. The webmail's DOMPurify drops it as well.
const DANGEROUS_ATTR = /^(?:on|srcdoc$|ping$|formmethod$|formenctype$|formtarget$|form$|contenteditable$)/;
const URI_ATTRS = new Set(['href', 'src', 'action', 'xlink:href', 'formaction', 'poster', 'background']);

/**
 * Drop forbidden tags and dangerous attributes, neutralise unsafe URIs. One
 * pass over the message, read the way the browser will: every tag it writes
 * was checked, whatever stood before or between the dropped ones.
 */
export function stripDangerousTags(html: string): string {
  return rewriteTags(html, (tag, attrs) => {
    if (FORBIDDEN_ELEMENTS.has(tag)) return 'element';
    if (FORBIDDEN_TAGS.has(tag) || !SAFE_TAG_NAME.test(tag)) return false;
    const kept: ParsedAttr[] = [];
    for (const attr of attrs) {
      if (!SAFE_ATTR_NAME.test(attr.name)) continue;
      const name = asciiLower(attr.name);
      if (DANGEROUS_ATTR.test(name)) continue;
      if (attr.value !== null && URI_ATTRS.has(name)) {
        kept.push({ name: attr.name, value: safeUri(attr.value) });
      } else if (attr.value !== null && name === 'srcset') {
        // srcset is a list: check every candidate's scheme individually so
        // an allowed first candidate can't wave a `data:image/svg+xml` through.
        kept.push({ name: attr.name, value: safeSrcset(attr.value) });
      } else {
        kept.push(attr);
      }
    }
    return kept;
  });
}

function decodeUriEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_m, dec: string) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&(?:amp|colon|tab|newline);/gi, (m) =>
      m.toLowerCase() === '&amp;' ? '&' : m.toLowerCase() === '&colon;' ? ':' : '',
    )
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0020]+/g, '');
}

function safeUri(raw: string): string {
  // Decode HTML entities and strip control chars before scheme matching:
  // `&#x6A;avascript:` and `java\nscript:` are the two classic bypass shapes
  // that survive a naive prefix check.
  const trimmed = decodeUriEntities(raw).toLowerCase();
  // Block every non-allowlisted scheme rather than denylist-known-bad. Any
  // scheme followed by a colon that isn't on the allow list goes to #blocked.
  const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1];
    const allowed = new Set(['http', 'https', 'mailto', 'tel', 'sms', 'cid']);
    if (allowed.has(scheme)) return raw;
    if (scheme === 'data') {
      // Only raster data:image/* is safe to inline. SVG is excluded because
      // the regex sanitizer cannot inspect bytes inside a data: URI, so an SVG
      // payload can carry <script>/<foreignObject> it never sees.
      return RASTER_IMAGE_DATA_URI.test(trimmed) ? raw : '#blocked';
    }
    return '#blocked';
  }
  // A colon before the first `/`, `?` or `#` is still a scheme to the
  // browser, which decodes every named character reference (`&period;`,
  // `&plus;`, `&fjlig;`, ...) while the decoder above knows only a few: a
  // scheme spelled with one of those reaches here undecoded. A relative URL
  // can't start that way, so anything that does is refused.
  if (/^[^/?#]*:/.test(trimmed)) return '#blocked';
  // No scheme: relative URL, fragment, or plain text. Safe to keep as-is.
  return raw;
}

/**
 * srcset candidates are comma-separated `url [descriptor]` pairs, but a data:
 * URI itself contains commas, so the value can't be split reliably. Check
 * every `data:` occurrence where it stands and drop the whole attribute when
 * one is not an allowed raster image; otherwise keep only http(s)/cid/data
 * candidates.
 */
function safeSrcset(value: string): string {
  const dataUris = value.match(/data:[^,\s]*,?/gi);
  if (dataUris && dataUris.some((uri) => !RASTER_IMAGE_DATA_URI.test(uri))) return '';
  if (/data:/i.test(value)) return value;
  const candidates = value.split(',').map((c) => c.trim()).filter(Boolean);
  const kept = candidates.filter((cand) => {
    const url = decodeUriEntities(cand.split(/\s+/)[0] ?? '').toLowerCase();
    const scheme = url.match(/^([a-z][a-z0-9+.-]*):/)?.[1];
    return !scheme || scheme === 'http' || scheme === 'https' || scheme === 'cid';
  });
  return kept.join(', ');
}

// URLs are found in the text as written, then escaped: found in the escaped
// text, `<https://…>` kept its `&gt;` and a trailing `)` went along too.
export function plainTextToSafeHtml(text: string): string {
  return splitTextLinks(text)
    .map((seg) => {
      const shown = escapeHtml(seg.text);
      return seg.url ? `<a href="${escapeHtml(seg.url)}" rel="noopener noreferrer">${shown}</a>` : shown;
    })
    .join('');
}

// ─── External-resource detection / blocking ──────────────────────────────

/**
 * True if a resource URL would trigger an external (network) fetch once the
 * engine normalizes it. The URL parser removes ASCII tab/newline characters
 * anywhere in the string and trims leading/trailing C0-control + space before
 * resolving, so `"\n\nhttps://t"` and `"h\ttps://t"` are both external even
 * though they don't literally start with "https://". It also takes
 * `https:/t` and `https:t` for `https://t`, and a backslash for a slash.
 * Protocol-relative `//host` is external too. data:, blob:, and cid: never count as external.
 */
export function isExternalResourceUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  // eslint-disable-next-line no-control-regex
  const normalized = value.replace(/[\u0000-\u0020]+/g, '');
  return /^(?:https?:|[/\\]{2})/i.test(normalized);
}

/**
 * Decode CSS escape sequences so escaped tracking URLs can be recognised.
 * `\68ttp://x` and `\000068ttp://x` both decode to `http://x`. Handles the two
 * CSS escape forms: 1-6 hex digits (optionally followed by one whitespace)
 * and a backslash before any other character.
 */
export function decodeCssEscapes(value: string): string {
  return value.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_full, hex, char) => {
    if (hex) return cssEscapeChar(parseInt(hex, 16));
    return char ?? '';
  });
}

// The character a hex escape stands for. Past U+10FFFF and surrogates are
// U+FFFD to CSS; String.fromCodePoint would throw on the former.
function cssEscapeChar(code: number): string {
  if (!code) return '';
  if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd';
  return String.fromCodePoint(code);
}

/**
 * `css` with its escapes decoded, plus for every decoded UTF-16 unit the
 * index in `css` its source starts at (and `css.length` at the end), so a
 * match in the decoded text can be cut out of the original.
 */
function decodeCssEscapesMapped(css: string): { text: string; from: number[] } {
  const parts: string[] = [];
  const from: number[] = [];
  const escape = /\\([0-9a-fA-F]{1,6})\s?|\\(.)/y;
  let i = 0;
  while (i < css.length) {
    const start = i;
    let piece = css[i];
    if (piece === '\\') {
      escape.lastIndex = i;
      const m = escape.exec(css);
      if (m) {
        piece = m[1] ? cssEscapeChar(parseInt(m[1], 16)) : m[2];
        i += m[0].length;
      } else {
        i++;
      }
    } else {
      i++;
    }
    parts.push(piece);
    for (let k = 0; k < piece.length; k++) from.push(start);
  }
  from.push(css.length);
  return { text: parts.join(''), from };
}

// A `url(` the text ends in without closing it still loads: the end of the
// sheet or the attribute closes it.
const CSS_URL_PATTERN = /url\(\s*['"]?([^)]*)\)?/gi;
const CSS_EXTERNAL_IMPORT = /@import\s+(['"])\s*(?:https?:)?\/\/[^'"]*\1[^;]*;?/gi;
// image-set() also takes its images as plain strings: image-set("a.png" 1x).
const CSS_IMAGE_SET = /(?:-webkit-)?image-set\(/gi;

/**
 * The strings inside each image-set(...) of `text` that name an external
 * resource. All of them are read in one pass: an image-set( may start where
 * an earlier one still reads a string, so at every character there is one
 * reading outside a string and one inside each kind of quote, each with the
 * parentheses it has open (0: no image-set there).
 */
function externalImageSetStrings(text: string): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  const inString: Record<string, { open: number; start: number }> = {
    '"': { open: 0, start: 0 },
    "'": { open: 0, start: 0 },
  };
  const endString = (start: number, valueEnd: number, end: number) => {
    if (isExternalResourceUrl(text.slice(start + 1, valueEnd))) found.push({ start, end });
  };
  let outside = 0;
  CSS_IMAGE_SET.lastIndex = 0;
  let next = CSS_IMAGE_SET.exec(text);
  for (let i = next ? next.index + next[0].length : text.length; i < text.length; i++) {
    if (next && i === next.index + next[0].length) {
      outside = Math.max(outside, 1);
      next = CSS_IMAGE_SET.exec(text);
    }
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const string = inString[ch];
      if (string.open > 0) endString(string.start, i, i + 1);
      const open = outside;
      outside = string.open;
      string.open = open;
      string.start = i;
    } else if (outside > 0) {
      if (ch === '(') outside++;
      else if (ch === ')') outside--;
    }
  }
  for (const string of Object.values(inString)) {
    if (string.open > 0) endString(string.start, text.length, text.length);
  }
  return found;
}

/**
 * Neutralise external references in CSS: background `url()` (also one the
 * text ends in), `@font-face` sources, `@import` and the strings of
 * `image-set()`. Matching runs on the text with its escapes decoded,
 * because the "css escape" tracker escapes the `url` keyword itself
 * (`\75\72\6C(` -> `url(`), but only the matches are cut from the original:
 * the rest keeps its escapes. Writing the decoded text back turned
 * `\5c 75rl(` into `\75rl(`, which the engine reads as `url(` again, and an
 * escaped quote into one that ends the string. Returns the original string
 * when nothing external is present, so callers can detect a change by
 * identity. (#457)
 */
export function stripExternalStyleSheetCss(css: string): string {
  if (!css || !/url|@import|image-set|\\/i.test(css)) return css;
  const { text, from } = decodeCssEscapesMapped(css);
  const cuts: Array<{ start: number; end: number; with: string }> = [];
  for (const m of text.matchAll(CSS_URL_PATTERN)) {
    if (isExternalResourceUrl(m[1])) cuts.push({ start: m.index, end: m.index + m[0].length, with: 'url()' });
  }
  for (const m of text.matchAll(CSS_EXTERNAL_IMPORT)) {
    cuts.push({ start: m.index, end: m.index + m[0].length, with: '' });
  }
  for (const s of externalImageSetStrings(text)) cuts.push({ ...s, with: '""' });
  for (const u of externalUrlsByThemselves(text)) cuts.push({ ...u, with: 'url()' });
  if (cuts.length === 0) return css;
  cuts.sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const cut of cuts) {
    const start = from[cut.start];
    // One that starts inside the cut before it can end after it: the rest goes too.
    if (start >= at) out += css.slice(at, start) + cut.with;
    at = Math.max(at, from[cut.end]);
  }
  return out + css.slice(at);
}

// A `url(` and its address, up to the `)` or the next `url(`.
const CSS_URL_ALONE = /url\(\s*['"]?([^)]*?)(?=\)|url\(|$)/gi;

/**
 * Every `url(` of `text` with an external address, each read by itself: one
 * that stands in a comment or a string ends at the next `)`, which can be
 * that of another `url(`.
 */
function externalUrlsByThemselves(text: string): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  let end = 0;
  for (const m of text.matchAll(CSS_URL_ALONE)) {
    if (!isExternalResourceUrl(m[1])) continue;
    const from = m.index + m[0].length;
    if (end <= from) end = text.indexOf(')', from) + 1 || text.length;
    found.push({ start: m.index, end });
  }
  return found;
}

/** True if any `url(...)` in a CSS string resolves to an external resource. */
export function styleHasExternalUrl(style: string): boolean {
  return stripExternalStyleSheetCss(style) !== style;
}

/** Replace every external `url(...)` in a CSS string with an empty `url()`. */
export function stripExternalCssUrls(style: string): string {
  return stripExternalStyleSheetCss(style);
}

/**
 * An attribute value as the browser reads it: its character references
 * decoded the way the HTML parser decodes them in a value. Every attribute
 * the banner looks at is judged on this, before it is split or parsed.
 */
function attributeText(value: string): string {
  return decodeCharacterReferences(value, true);
}

/** Whether an attribute's URL (src, poster, background) is external. */
function isExternalAttrUrl(value: string | null | undefined): boolean {
  return !!value && isExternalResourceUrl(attributeText(value));
}

/** Whether a srcset names an external candidate; split only after decoding, as the browser does. */
function srcsetHasExternalUrl(srcset: string): boolean {
  return attributeText(srcset)
    .split(',')
    .some((candidate) => isExternalResourceUrl(candidate.trim().split(/\s+/)[0]));
}

function appendStyle(attrs: ParsedAttr[], extra: string): void {
  const style = attrs.find((a) => a.name.toLowerCase() === 'style');
  if (style) {
    style.value = `${style.value ?? ''};${extra}`;
  } else {
    attrs.push({ name: 'style', value: extra });
  }
}

export interface BlockExternalResult {
  html: string;
  /** True when at least one external resource was actually neutralised. */
  blocked: boolean;
}

/**
 * Neutralise every external-resource vector, stashing the original value in
 * a `data-blocked-*` attribute. Covers the vectors beyond a bare `<img src>`:
 * whitespace/newline in src, `<picture><source srcset>`, `<video poster>` /
 * media src, the legacy `background` attribute, inline `style` url()
 * (including CSS-escaped URLs) and `<style>` block CSS. The strict CSP the
 * caller derives from the policy is the guaranteed network-level backstop;
 * this pass drives the banner and the placeholder swap.
 */
export function blockExternalResources(html: string): BlockExternalResult {
  let blocked = false;

  const out = mapTags(html, (tag, attrs) => {
    let changed = false;
    const get = (name: string) => attrs.find((a) => a.name.toLowerCase() === name);
    const remove = (name: string) => {
      const i = attrs.findIndex((a) => a.name.toLowerCase() === name);
      if (i >= 0) attrs.splice(i, 1);
    };

    // The parser reads an `<image>` start tag as `<img>`.
    const isImg = tag === 'img' || tag === 'image';

    if (isImg) {
      const src = get('src');
      if (src?.value && isExternalAttrUrl(src.value)) {
        attrs.push({ name: 'data-blocked-src', value: src.value.trim() });
        src.value = TRANSPARENT_BLOCKED_PIXEL;
        const alt = get('alt');
        if (alt) alt.value = ''; else attrs.push({ name: 'alt', value: '' });
        appendStyle(attrs, 'display:none');
        changed = true;
      }
    }

    if (isImg || tag === 'source') {
      const srcset = get('srcset');
      if (srcset?.value && srcsetHasExternalUrl(srcset.value)) {
        attrs.push({ name: 'data-blocked-srcset', value: srcset.value });
        remove('srcset');
        changed = true;
      }
    }

    if (tag === 'source' || tag === 'video' || tag === 'audio' || tag === 'track') {
      const src = get('src');
      if (src?.value && isExternalAttrUrl(src.value)) {
        attrs.push({ name: 'data-blocked-src', value: src.value.trim() });
        remove('src');
        changed = true;
      }
    }

    if (tag === 'video' || tag === 'audio') {
      const poster = get('poster');
      if (poster?.value && isExternalAttrUrl(poster.value)) {
        attrs.push({ name: 'data-blocked-poster', value: poster.value.trim() });
        remove('poster');
        changed = true;
      }
    }

    const bg = get('background');
    if (bg?.value && isExternalAttrUrl(bg.value)) {
      attrs.push({ name: 'data-blocked-background', value: bg.value.trim() });
      remove('background');
      changed = true;
    }

    // The CSS as the browser reads it, with the value's character references
    // decoded; written back with its `&` escaped, so it reads the same again.
    const style = get('style');
    const css = style?.value ? attributeText(style.value) : '';
    if (style?.value && styleHasExternalUrl(css)) {
      attrs.push({ name: 'data-blocked-style', value: style.value });
      style.value = stripExternalCssUrls(css).replace(/&/g, '&amp;');
      changed = true;
    }

    if (changed) blocked = true;
    return changed ? attrs : null;
  }, (tag, css) => {
    // <style> sheets, read where the tokenizer finds them: a regex over the
    // markup also matched `<style>` inside an attribute value and rewrote
    // the attributes after it.
    if (tag !== 'style') return css;
    const stripped = stripExternalStyleSheetCss(css);
    if (stripped !== css) blocked = true;
    return stripped;
  });

  return { html: out, blocked };
}

/** True when the HTML references at least one external (network) resource. */
export function hasRemoteContent(html: string): boolean {
  return blockExternalResources(html).blocked;
}

// ─── Styles ──────────────────────────────────────────────────────────────

// Base styles for HTML emails - mirrors the webmail iframe body.
// Emails are authored for light mode; they are rendered true-to-life, and in
// dark mode their colours are rewritten after layout by the injected pass in
// ./email-dark-mode.
function baseStyles(bodyPadding: string, readingColumn: ReadingColumn | undefined): string {
  return `
html { background: #ffffff; height: auto !important; }
/* The injected reporter lays wide content out at its natural width and scales
   it down to fit; overflow-x: hidden kills any residual sideways scrolling. */
html, body { overflow-x: hidden; }
/* Some emails put height:100% on a full-bleed wrapper, which with our
   auto-height measurement clips the content to a sliver. Neutralise it. */
[style*="height:100%"], [style*="height: 100%"] { height: auto !important; }
body {
  margin: 0;
  padding: ${bodyPadding};
  height: auto !important;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.6;
  color: #1a1a1a;
  background: #ffffff;
  word-wrap: break-word;
  overflow-wrap: break-word;
}
${readingColumn ? '' : `/* A wide reading pane (tablet): keep lines readable instead of running
   150+ characters across. Phones never reach the breakpoint. */
@media (min-width: 840px) {
  body { max-width: 720px; margin-left: auto; margin-right: auto; }
}
`}${readingColumn === 'measure' ? `body:not([${MEASURE_RELEASED_ATTR}]) { max-width: ${READING_MEASURE} !important; margin-left: auto !important; margin-right: auto !important; min-width: 0 !important; }
` : ''}/* Only force the cap on images and tables that set no max-width of their own:
   an !important 100% also overrides a sender's inline max-width, so an image
   sized by max-width + max-height + width:100% grows to the pane width while
   its max-height still clamps the height (squashed), and a table with
   max-width:300px spans the pane. Content wider than the pane is still
   scaled to fit by the injected reporter. height stays !important so a fixed
   inline height cannot squash an image. (#790) */
img:not([style*="max-width"]) { max-width: 100% !important; }
img[style*="max-width"] { max-width: 100%; }
img { height: auto !important; }
a { color: #1a73e8; }
table:not([style*="max-width"]) { max-width: 100% !important; }
table[style*="max-width"] { max-width: 100%; }
table { table-layout: auto; overflow-wrap: break-word; }
td, th { overflow-wrap: break-word; }
pre { white-space: pre-wrap; word-wrap: break-word; }
`;
}

// Word emails rely on empty <p class=MsoNormal>&nbsp;</p> spacers for vertical
// rhythm. With our default line-height: 1.6 these stack into oversized gaps;
// tighten to match how Outlook/Gmail render the same source.
const WORD_HTML_CSS = `
body { line-height: 1.15; }
p.MsoNormal, li.MsoNormal, div.MsoNormal { margin: 0 0 6px; }
`;

// Matches the webmail's `emailHasNativeDarkMode` detector: true if the HTML
// contains a `@media (prefers-color-scheme: dark)` rule.
export function hasNativeDarkMode(html: string): boolean {
  return /prefers-color-scheme\s*:\s*dark/i.test(html);
}

function isWordHtml(html: string): boolean {
  return /class=["']?(?:Mso|WordSection)|<o:p[\s>/]|urn:schemas-microsoft-com:office:office/i.test(html);
}

// The parser merges the attributes of an email's own <html>/<body> tags into
// our document's where ours lack them, so a direction the sender declared
// there applies as long as we don't set one first.
function declaresOwnDirection(html: string): boolean {
  return hasTag(html, /<(?:html|body)\b[^>]*/gi, (tag) => /\sdir\s*=/i.test(tag));
}

/** Whether a tag that `tags` finds (each up to its `>`) passes the test. */
function hasTag(html: string, tags: RegExp, test: (tag: string) => boolean): boolean {
  for (const m of html.matchAll(tags)) if (test(m[0])) return true;
  return false;
}

// "auto" spacing: only drop our gutter when the mail paints a full-bleed
// background canvas (a width:100% element carrying a background colour) - the
// one case where the gutter shows as a frame around the email's own
// background.
function hasFullBleedCanvas(html: string): boolean {
  return hasTag(html, /<(?:table|div|body)\b[^>]*/gi, (tag) =>
    /\bwidth\s*=\s*(?:["']\s*)?100%|width\s*:\s*100%/i.test(tag)
    && /\bbgcolor\s*=|background(?:-color)?\s*:/i.test(tag));
}

// ─── cid: inline images ──────────────────────────────────────────────────

// Returns the set of cid references (without the `cid:` prefix or angle
// brackets) used by <img src="cid:...">, for callers that prefetch inline blobs.
export function extractCidRefs(html: string): string[] {
  const out = new Set<string>();
  const re = /\bcid:([^"'\s)>]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    out.add(m[1].replace(/^<|>$/g, ''));
  }
  return Array.from(out);
}

/**
 * The Content-IDs a `cid:` reference may mean, in the order to try them: as
 * written, with its character references decoded, and percent-decoded, as
 * RFC 2392 writes characters a URL can't hold (`logo%40example.com`).
 */
export function cidForms(ref: string): string[] {
  const bare = (id: string) => id.replace(/^<|>$/g, '');
  const decoded = decodeCharacterReferences(ref, true);
  const forms = new Set([bare(ref), bare(decoded)]);
  try {
    forms.add(bare(decodeURIComponent(decoded)));
  } catch { /* a stray % is part of the id */ }
  return Array.from(forms);
}

/**
 * A resolved inline image: an image type and nothing but base64 after it.
 * The type comes from the part's Content-Type when the bytes aren't a known
 * format, and the server hands that header over verbatim, quotes and `>`
 * included.
 */
const INLINE_IMAGE_DATA_URI = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]*$/i;

export function isInlineImageDataUri(uri: string | null | undefined): boolean {
  return !!uri && INLINE_IMAGE_DATA_URI.test(uri);
}

// Swap `cid:` references for their resolved data: URI inside src (and the
// legacy background) attributes only, through the tokenizer, on the
// sanitised markup. A string replace on the whole document also rewrote
// text and other attributes, and wrote a map value into the markup as is.
function replaceCidRefs(html: string, cidMap: Record<string, string>): string {
  return mapTags(html, (_tag, attrs) => {
    let changed = false;
    for (const attr of attrs) {
      if (attr.value === null) continue;
      const name = asciiLower(attr.name);
      if (name !== 'src' && name !== 'background') continue;
      const raw = attr.value.trim();
      const url = /^cid:/i.test(raw) ? raw : decodeUriEntities(raw);
      if (!/^cid:/i.test(url)) continue;
      const uri = cidForms(url.slice(4)).map((id) => cidMap[id]).find(Boolean) ?? '';
      attr.value = isInlineImageDataUri(uri) ? uri : TRANSPARENT_BLOCKED_PIXEL;
      changed = true;
    }
    return changed ? attrs : null;
  });
}

// ─── Document assembly ───────────────────────────────────────────────────

export type MessageSpacing = 'auto' | 'always' | 'edge';

export interface WrapOptions {
  /** Neutralise external resources and switch to the strict CSP. */
  blockRemoteImages?: boolean;
  cidMap?: Record<string, string>;
  /** When true, the host renders in dark mode: the head gets the dark
   *  fallback colours and the body stays hidden until the recolour pass ran. */
  isDark?: boolean;
  darkCanvas?: string;
  messageSpacing?: MessageSpacing;
  readingColumn?: ReadingColumn;
}

export interface PreparedEmailHtml {
  html: string;
  /** Shown dark: the recolour pass (./email-dark-mode) has to run. */
  recolorDark: boolean;
  /** The email ships its own `prefers-color-scheme: dark` rules. */
  hasNativeDark: boolean;
  /** At least one external resource was neutralised. */
  blockedExternal: boolean;
}

function buildCsp(strict: boolean): string {
  // Strict CSP. The document carries no script of its own: the measurement,
  // swipe, zoom and quote bridges arrive as react-native-webview's injected
  // JavaScript (evaluateJavascript on Android, WKUserScript/evaluateJavaScript
  // on iOS), which page CSP doesn't govern, and they attach listeners with
  // addEventListener. So script-src is 'none': if markup ever slips past
  // `stripDangerousTags`, its inline handlers and scripts still don't run.
  //
  // In blocking mode img/media/font are restricted to data: only - the
  // network-level backstop for every tracking vector, including ones the
  // attribute pass can't see.
  const resources = strict
    ? ['img-src data: cid:', 'font-src data:', "media-src 'none'"]
    : ['img-src data: cid: https: http:', 'font-src data: https: http:', 'media-src data: https: http:'];
  return [
    "default-src 'none'",
    "script-src 'none'",
    "style-src 'unsafe-inline'",
    ...resources,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Turn a raw HTML body into a complete, sandboxed document. `recolorDark` is
 * returned so the caller injects the recolour pass exactly when the head
 * hides the body for it (a mismatch between the CSS decision and the script
 * decision was native #49).
 */
export function prepareEmailHtml(innerHtml: string, options: WrapOptions = {}): PreparedEmailHtml {
  const { blockRemoteImages = false, cidMap, isDark = true, darkCanvas, messageSpacing = 'auto', readingColumn } = options;
  const cleaned = stripDangerousTags(innerHtml);
  const withCids = cidMap ? replaceCidRefs(cleaned, cidMap) : cleaned;
  let processed = withCids;
  let blockedExternal = false;
  if (blockRemoteImages) {
    const res = blockExternalResources(withCids);
    processed = res.html;
    blockedExternal = res.blocked;
  }

  const hasNativeDark = hasNativeDarkMode(processed);
  // The recolour pass runs on every mail shown dark, also one with its own
  // dark styles: those are pinned to the app's theme below, and the pass
  // leaves colours that are already dark or readable alone (webmail
  // email-viewer.tsx recolorDark).
  const recolorDark = isDark;
  const colorScheme = emailColorScheme(isDark, hasNativeDark);
  const darkCss = recolorDark ? emailDarkModeCss(emailDarkCanvas(darkCanvas)) : '';
  const rootClass = recolorDark ? ` class="${DARK_PENDING_CLASS}"` : '';

  const word = isWordHtml(processed);
  const hasStyleTag = /<style\b/i.test(processed);
  const autoDropsGutter = hasStyleTag && !word && hasFullBleedCanvas(processed);
  const dropGutter = messageSpacing === 'edge' || (messageSpacing === 'auto' && autoDropsGutter);
  const bodyPadding = dropGutter ? '0' : '16px';
  // dir="auto" lets the first strong character pick the direction, so
  // right-to-left mail reads right-to-left.
  const bodyDir = declaresOwnDirection(processed) ? '' : ' dir="auto"';

  const html = `<!doctype html>
<html${rootClass} style="color-scheme: ${colorScheme};">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<meta http-equiv="Content-Security-Policy" content="${buildCsp(blockRemoteImages)}">
<meta name="referrer" content="no-referrer">
<style>${baseStyles(bodyPadding, readingColumn)}${word ? WORD_HTML_CSS : ''}${darkCss}</style>
</head>
<body${bodyDir}>${resolveColorSchemeMedia(processed, isDark)}<style>html,body{height:auto!important;min-height:0!important;max-height:none!important}</style></body>
</html>`;

  return { html, recolorDark, hasNativeDark, blockedExternal };
}

export function wrapEmailHtml(innerHtml: string, options: WrapOptions = {}): string {
  return prepareEmailHtml(innerHtml, options).html;
}

export type PlainTextFont = 'sans' | 'mono';

// Wrap a plain-text body (already run through `plainTextToSafeHtml`) for the
// WebView. Mirrors the webmail's plain-text render path: app font by default
// (monospace on request, #830), `white-space: pre-wrap`, native dark theme
// (no filter inversion), and a dark-mode-appropriate link colour.
/** The app theme's colours for a plain-text body read in dark mode. */
export interface PlainTextColors {
  background: string;
  text: string;
  link: string;
}

/** A theme colour for a style sheet: nothing that could end the declaration or the element. */
function cssColor(value: string, fallback: string): string {
  const cleaned = value.replace(/[<>{};\\]/g, '').trim();
  return cleaned || fallback;
}

export function wrapPlainTextEmail(
  innerHtml: string,
  options: {
    isDark?: boolean;
    font?: PlainTextFont;
    fontPx?: number;
    darkColors?: PlainTextColors;
    /**
     * The app's reading font (Settings > Accessibility > Font). "Same as
     * above" (sans) draws the body in it, as the webmail does for a plain
     * body in the app document; monospace stays monospace.
     */
    readingFont?: AppFont;
    readingColumn?: ReadingColumn;
  } = {},
): string {
  const { isDark = true, font = 'sans', fontPx = 14, darkColors, readingFont, readingColumn } = options;
  const cleaned = stripDangerousTags(innerHtml);
  const reading = font === 'sans' ? readingFont : undefined;

  // In dark mode the body takes the app theme's ground, text and link colours
  // when they are given (a built-in dark theme isn't #0a0a0a); light mode
  // stays on white like HTML mail.
  const bg = isDark ? cssColor(darkColors?.background ?? '', '#0a0a0a') : '#ffffff';
  const fg = isDark ? cssColor(darkColors?.text ?? '', '#fafafa') : '#1a1a1a';
  const link = isDark ? cssColor(darkColors?.link ?? '', '#60a5fa') : '#1a73e8';
  const fontFamily = font === 'mono'
    ? 'ui-monospace, Menlo, Consolas, "SF Mono", monospace'
    : mailFontStack(reading);

  const styles = `${readingFontFaceCss(reading)}
html, body { background: ${bg}; }
/* Pinch-zoomed content overflows sideways; it is panned via the injected
   transform, never via native horizontal scrolling. */
html, body { overflow-x: hidden; }
body {
  margin: 0;
  padding: 16px;
  font-family: ${fontFamily};
  font-size: ${fontPx}px;
  line-height: 1.6;
  color: ${fg};
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: break-word;
}
a { color: ${link}; text-decoration: underline; }
details > summary::-webkit-details-marker { display: none; }
${readingColumn ? '' : `/* A wide reading pane (tablet): about 80 characters a line. */
@media (min-width: 840px) { body { max-width: 80ch; } }
`}${readingColumn === 'measure' ? `body { max-width: ${font === 'mono' ? '80ch' : READING_MEASURE}; margin-left: auto; margin-right: auto; }
` : ''}`;

  return `<!doctype html>
<html style="color-scheme: ${isDark ? 'dark' : 'light'};">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<meta http-equiv="Content-Security-Policy" content="${buildCsp(true)}">
<style>${styles}</style>
</head>
<body dir="auto">${cleaned}</body>
</html>`;
}

// Mirrors the webmail's `hasMeaningfulHtmlBody` (lib/signature-utils.ts).
// Returns false when the HTML is an auto-generated minimal wrapper around plain
// text (no <br>, no links, no rich tags) - the caller should fall back to the
// textBody in that case, since the server-side HTML often collapses newlines.
const MEANINGFUL_HTML_RE = /<(?:table|img|style|b|strong|i|em|u|font|h[1-6]|ul|ol|blockquote|br)\b/i;

/** Whether `attr` follows one of the `tags` before the next `>`. */
function hasTagWithAttr(html: string, tags: RegExp, attr: RegExp): boolean {
  // Both are looked up again only once passed, so no part is scanned twice.
  let at = -1;
  let gt = -1;
  for (const m of html.matchAll(tags)) {
    const from = m.index + m[0].length;
    if (at < from) {
      attr.lastIndex = from;
      const found = attr.exec(html);
      if (!found) return false;
      at = found.index;
    }
    if (gt < from) {
      gt = html.indexOf('>', from);
      if (gt < 0) return true;
    }
    if (gt > at) return true;
  }
  return false;
}

export function hasMeaningfulHtmlBody(html: string): boolean {
  if (!html.trim()) return false;
  if (MEANINGFUL_HTML_RE.test(html)) return true;
  if (hasTagWithAttr(html, /<a\b/gi, /\bhref=/gi)) return true;
  if (hasTagWithAttr(html, /<(?:div|span|p)\b/gi, /\bstyle=/gi)) return true;
  // Fallback: more than one block element suggests structure.
  const blockMatches = html.match(/<(?:p|div|blockquote|li)\b/gi);
  return (blockMatches?.length ?? 0) > 1;
}

/**
 * Whether an HTML body shows nothing: no text once the tags, styles and
 * comments are gone, and no picture. Outlook writes one around a winmail.dat
 * or a message forwarded as an attachment: Word styles and a `&nbsp;`.
 */
export function isEmptyHtmlBody(html: string): boolean {
  let picture = false;
  const text = rewriteTags(html, (tag) => {
    if (tag === 'img') picture = true;
    return false;
  });
  return !picture && text.replace(/&nbsp;|&#160;|&#xa0;/gi, ' ').trim() === '';
}

// Inspect the first bytes of an inline image so the data: URI carries a MIME
// the engine will decode. Some clients label cid parts `application/octet-
// stream` (#543), which Chromium/WebKit refuse to render as an image.
export function sniffImageMime(bytes: Uint8Array, fallback?: string): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  // The declared type goes into a data: URI, and the server returns the
  // part's Content-Type verbatim: only a plain `image/<subtype>` is used.
  const f = (fallback || '').toLowerCase().split(';')[0].trim();
  if (/^image\/[a-z0-9.+-]+$/.test(f)) return f;
  return 'application/octet-stream';
}

/**
 * Whether a navigation request from the message WebView is the user tapping
 * a link in the top document. iOS reports how a navigation started; Android
 * leaves `navigationType` at 'other' for everything, so there only the frame
 * check applies.
 */
export function isUserLinkNavigation(
  request: { navigationType?: string; isTopFrame?: boolean },
  platform: string,
): boolean {
  if (request.isTopFrame === false) return false;
  if (platform === 'ios') return request.navigationType === 'click';
  return true;
}
