/**
 * Quote collapsing for the email viewer (webmail #480, port of
 * `lib/quote-collapse.ts`).
 *
 * When a reply carries the original message as a trailing quote, hide it by
 * default and inject a Gmail-style pill with Tabler's dots that toggles it.
 *
 * The HTML path runs inside the WebView, so it ships as an injected script
 * (`buildQuoteCollapseScript`) rather than a DOM function - the page has no
 * app CSS and the RN side has no DOM. Plain-text bodies are collapsed at
 * string level (`collapsePlainTextQuotes`) with a script-less
 * <details>/<summary> toggle.
 *
 * Two kinds of markers:
 *  - container: an element that wraps the entire quoted original. Hiding the
 *    element hides the quote.
 *  - separator: a header/divider element ("From: …" block, attribution line)
 *    that the quoted original FOLLOWS as siblings. Everything from the marker
 *    to the end of the body is hidden.
 */

import { PAGE_DOM_SOURCE } from './page-dom';
import { htmlIcon } from './html-glyphs';

/** Tabler's dots, the pill's only content. */
const DOTS = htmlIcon('dots', 14).replace('<svg ', '<svg style="display:block" ');

export interface QuoteCollapseLabels {
  /** Accessible label while collapsed, e.g. "Show quoted text". */
  show: string;
  /** Accessible label while expanded, e.g. "Hide quoted text". */
  hide: string;
}

// Document order decides which marker wins when several are present.
export const QUOTE_CONTAINER_SELECTORS = [
  // Bulwark's own reply/forward island.
  'div[data-quoted-html]',
  // Gmail: gmail_quote_container (2023+) wraps gmail_attr + gmail_quote.
  'div.gmail_quote_container',
  'div.gmail_quote',
  // Apple Mail / Thunderbird quoted body.
  'blockquote[type="cite"]',
  'div.yahoo_quoted',
  'blockquote.protonmail_quote',
  'div.protonmail_quote',
];

export const QUOTE_SEPARATOR_SELECTORS = [
  // Outlook (desktop + OWA): "From:/Sent:/To:/Subject:" header block; the
  // quoted message body follows as siblings.
  '#divRplyFwdMsg',
  '#appendonsend',
  // Outlook for Windows: the same header block without the id, marked only by
  // its top rule (webmail #1476). Older versions draw it in #B5C4DF.
  'div[style*="border-top:solid #E1E1E1" i]',
  'div[style*="border-top: solid #E1E1E1" i]',
  'div[style*="border-top:solid #B5C4DF" i]',
  'div[style*="border-top: solid #B5C4DF" i]',
  // Outlook for iOS and Android.
  '#mail-editor-reference-message-container',
  // Thunderbird attribution line ("On …, X wrote:"); the blockquote follows.
  'div.moz-cite-prefix',
];

/** Marks the injected toggle button. */
export const QUOTE_TOGGLE_ATTR = 'data-quote-toggle';
/** Marks elements hidden by the collapse; value stores the original inline display. */
export const QUOTE_COLLAPSED_ATTR = 'data-quote-collapsed';

/**
 * The in-page implementation of `setupQuoteCollapse`, as a self-contained
 * script for `injectedJavaScript`. Idempotent per document. Uses inline
 * styles only (style-src allows inline; the dark-mode recolour pass runs
 * after it and converts the toggle like the rest of the mail).
 */
export function buildQuoteCollapseScript(labels: QuoteCollapseLabels): string {
  const cfg = JSON.stringify({
    containers: QUOTE_CONTAINER_SELECTORS,
    separators: QUOTE_SEPARATOR_SELECTORS,
    toggleAttr: QUOTE_TOGGLE_ATTR,
    collapsedAttr: QUOTE_COLLAPSED_ATTR,
    show: labels.show,
    hide: labels.hide,
  });
  return `
(function () {
  var C = ${cfg};
  var doc = document;
  ${PAGE_DOM_SOURCE}
  var body = pagePart(doc, 'body');
  if (!body || pageMarked(doc, 'quoteCollapse')) return;
  var all = C.containers.concat(C.separators).join(',');

  // The mail's elements are read through nodePart and nodeCall: a <form>
  // with <input name="closest"> has that input as its closest.
  function isText(node) { return nodePart(node, 'nodeType') === Node.TEXT_NODE; }
  function textOf(node) { return (nodePart(node, 'nodeValue') || '').trim(); }
  // An image counts as content (image-only replies exist), but not a hidden
  // one or the placeholder of a blocked image.
  function isVisibleImage(node) {
    return nodePart(node, 'tagName') === 'IMG'
      && !nodeCall(node, 'hasAttribute', ['data-blocked-src'])
      && nodePart(node, 'style').display !== 'none';
  }
  function hasVisibleContent(marker, side) {
    var bit = side === 'before' ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
    var walker = pageCall(doc, 'createTreeWalker', [body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT]);
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      var rel = nodeCall(marker, 'compareDocumentPosition', [node]);
      if (rel & Node.DOCUMENT_POSITION_CONTAINED_BY) continue;
      if (!(rel & bit)) continue;
      if (isText(node)) {
        if (textOf(node) !== '') return true;
      } else if (isVisibleImage(node)) {
        return true;
      }
    }
    return false;
  }
  // True when every visible piece of content after the marker sits inside a
  // quote container. iPhone Mail puts its attribution line in a cite
  // blockquote of its own and the original in a second one, so the first
  // quote is followed by more quote, not by a reply below it (#1476).
  function onlyQuotesAfter(marker) {
    var containers = C.containers.join(',');
    var walker = pageCall(doc, 'createTreeWalker', [body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT]);
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      var rel = nodeCall(marker, 'compareDocumentPosition', [node]);
      if (rel & Node.DOCUMENT_POSITION_CONTAINED_BY) continue;
      if (!(rel & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      var text = isText(node);
      var visible = text
        ? textOf(node) !== ''
        : isVisibleImage(node);
      if (!visible) continue;
      var el = text ? nodePart(node, 'parentElement') : node;
      if (!el || !nodeCall(el, 'closest', [containers])) return false;
    }
    return true;
  }
  // One walk in document order, remembering the last non-blank text: a
  // blockquote is reached before its own text, so that is the text preceding
  // it. Walking from the start again per blockquote took quadratic time and
  // froze the reader on a mail full of blockquotes (webmail quote-collapse.ts).
  function findAttributedBlockquote() {
    var walker = pageCall(doc, 'createTreeWalker', [body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT]);
    var last = null;
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      if (isText(node)) {
        var text = textOf(node);
        if (text !== '') last = text;
        continue;
      }
      if (nodePart(node, 'tagName') !== 'BLOCKQUOTE') continue;
      var parent = nodePart(node, 'parentElement');
      if (parent && nodeCall(parent, 'closest', ['blockquote'])) continue;
      if (last !== null && /:$/.test(last)) return node;
    }
    return null;
  }
  function hideElement(el) {
    var style = nodePart(el, 'style');
    nodeCall(el, 'setAttribute', [C.collapsedAttr, style.display || '']);
    style.display = 'none';
  }
  function collectSeparatorRange(marker) {
    var range = [marker];
    var el = marker;
    while (el && el !== body) {
      for (var sib = nodePart(el, 'nextElementSibling'); sib; sib = nodePart(sib, 'nextElementSibling')) range.push(sib);
      el = nodePart(el, 'parentElement');
    }
    return range;
  }

  var marker = nodeCall(body, 'querySelector', [all]) || findAttributedBlockquote();
  if (!marker) return;
  var isSeparator = C.separators.some(function (sel) { return nodeCall(marker, 'matches', [sel]); });
  if (!hasVisibleContent(marker, 'before')) return;
  if (!isSeparator && hasVisibleContent(marker, 'after')) {
    // Interleaved reply: real content after the quote container - leave as is.
    if (!onlyQuotesAfter(marker)) return;
    // More quote follows: fold the whole run from here to the end.
    isSeparator = true;
  }

  var hidden = isSeparator ? collectSeparatorRange(marker) : [marker];
  // Once collapsed, the next injection leaves it as it is.
  pageOnce(doc, 'quoteCollapse');
  var button = pageCall(doc, 'createElement', ['button']);
  button.type = 'button';
  button.setAttribute(C.toggleAttr, '');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', C.show);
  button.title = C.show;
  button.innerHTML = '${DOTS}';
  button.style.cssText =
    'display:inline-block;margin:12px 0 4px;padding:6px 14px;border:none;' +
    'border-radius:999px;background:#e3e6ea;color:#3c4043;font-size:11px;' +
    'line-height:1;cursor:pointer;font-family:inherit;';
  var markerParent = nodePart(marker, 'parentNode');
  if (markerParent) nodeCall(markerParent, 'insertBefore', [button, marker]);
  hidden.forEach(hideElement);
  button.addEventListener('click', function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    var expanded = button.getAttribute('aria-expanded') === 'true';
    hidden.forEach(function (el) {
      if (expanded) {
        hideElement(el);
      } else {
        nodePart(el, 'style').display = nodeCall(el, 'getAttribute', [C.collapsedAttr]) || '';
        nodeCall(el, 'removeAttribute', [C.collapsedAttr]);
      }
    });
    button.setAttribute('aria-expanded', String(!expanded));
    var label = expanded ? C.show : C.hide;
    button.setAttribute('aria-label', label);
    button.title = label;
    var report = pageGlobal(window, '__rnReport');
    if (typeof report === 'function') setTimeout(report, 0);
  });
})();
true;
`;
}

const escapeAttr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/**
 * Collapse the trailing ">"-quoted block of a plain-text email.
 *
 * Operates on the ESCAPED html produced by plainTextToSafeHtml (lines are
 * plain text with entities plus <a> tags, still newline-separated). The quote
 * run is wrapped in native <details>/<summary>, which toggles without any
 * script.
 *
 * Collapsed: the last run of "&gt;"-prefixed lines (interior blank lines
 * included). Left visible: everything before it (reply + attribution line),
 * and a trailing "-- " signature block after it. No-op when real content
 * follows the run (bottom-posted/interleaved reply), when there is no content
 * before it, or when there are no quote lines at all.
 */
export function collapsePlainTextQuotes(safeHtml: string, labels: QuoteCollapseLabels): string {
  const lines = safeHtml.split('\n');
  const isQuote = (l: string) => /^\s*&gt;/.test(l);

  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isQuote(lines[i])) { end = i; break; }
  }
  if (end === -1) return safeHtml;

  // Everything after the run must be blank or a "-- " signature block.
  let inSignature = false;
  for (let i = end + 1; i < lines.length; i++) {
    if (inSignature || lines[i].trim() === '') continue;
    if (/^--\s*$/.test(lines[i].trim())) { inSignature = true; continue; }
    return safeHtml;
  }

  // Walk back to the start of the run; blank lines BETWEEN quote lines are
  // part of it (start only ever lands on a quote line).
  let start = end;
  for (let i = end - 1; i >= 0; i--) {
    if (isQuote(lines[i])) start = i;
    else if (lines[i].trim() !== '') break;
  }

  // Never collapse the entire message down to just the toggle.
  if (!lines.slice(0, start).some((l) => l.trim() !== '')) return safeHtml;

  const before = lines.slice(0, start).join('\n');
  const quoted = lines.slice(start, end + 1).join('\n');
  const after = lines.slice(end + 1).join('\n');
  // Same pill look as the HTML-path toggle button; list-style:none hides the
  // native disclosure triangle.
  const summary =
    `<summary title="${escapeAttr(labels.show)}" style="display:inline-block;` +
    'list-style:none;margin:4px 0;padding:6px 14px;border-radius:999px;' +
    'background:#e3e6ea;color:#3c4043;font-size:11px;line-height:1;' +
    `cursor:pointer;">${DOTS}</summary>`;
  return `${before}\n<details>${summary}${quoted}</details>${after ? '\n' + after : ''}`;
}
