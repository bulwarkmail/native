import { PAGE_DOM_SOURCE } from './page-dom';
import { messageBodyNavigation } from './webview-navigation';
import { parseMailtoUrl } from './unsubscribe';

/** A long press on a link in a message (#250). */
export interface HeldLink {
  url: string;
  text: string;
}

/** How long a finger rests on a link before its sheet opens. */
const HOLD_MS = 450;
const MAX_TEXT = 2000;

/**
 * Posts `{ type: 'link', url, text }` when a finger rests on a link. The
 * system's own answers to that (the link's preview and menu, dragging it,
 * selecting its text) are kept from starting, and the release that follows
 * opens nothing. Listeners are passive except where they cancel something.
 */
export const LINK_HOLD_SCRIPT = `
(function () {
  ${PAGE_DOM_SOURCE}
  if (!pageOnce(document, 'linkHold')) return;
  var timer = null, x0 = 0, y0 = 0, held = false;
  function stop() { if (timer) clearTimeout(timer); timer = null; }
  function linkOf(node) {
    for (var i = 0; node && i < 64; i++) {
      if (nodePart(node, 'nodeType') === 1) {
        var name = String(nodePart(node, 'localName')).toLowerCase();
        if (name === 'a' || name === 'area') {
          var url = node.href;
          return typeof url === 'string' && url ? { el: node, url: url } : null;
        }
      }
      node = nodePart(node, 'parentNode');
    }
    return null;
  }
  function on(type, fn, passive) { pageCall(document, 'addEventListener', [type, fn, { passive: passive, capture: true }]); }
  on('touchstart', function (e) {
    stop();
    held = false;
    if (e.touches.length !== 1) return;
    var link = linkOf(e.target);
    if (!link) return;
    var style = nodePart(link.el, 'style');
    if (style && style.setProperty) {
      style.setProperty('-webkit-touch-callout', 'none', 'important');
      style.setProperty('-webkit-user-drag', 'none', 'important');
      style.setProperty('-webkit-user-select', 'none', 'important');
      style.setProperty('user-select', 'none', 'important');
    }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY;
    timer = setTimeout(function () {
      timer = null;
      held = true;
      var text = String(nodePart(link.el, 'textContent') || '').replace(/[ \\t\\r\\n]+/g, ' ').trim().slice(0, ${MAX_TEXT});
      if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'link', url: link.url, text: text }));
    }, ${HOLD_MS});
  }, true);
  on('touchmove', function (e) {
    var t = e.touches[0];
    if (!t || Math.abs(t.clientX - x0) > 10 || Math.abs(t.clientY - y0) > 10) stop();
  }, true);
  on('touchend', stop, true);
  on('touchcancel', stop, true);
  on('click', function (e) {
    if (!held) return;
    held = false;
    e.preventDefault();
    e.stopPropagation();
  }, false);
  function refuse(e) { if (linkOf(e.target)) e.preventDefault(); }
  on('dragstart', refuse, false);
  on('contextmenu', refuse, false);
  true;
})();
`;

export type MailLinkKind = 'web' | 'mail' | 'phone';

export interface MailLink {
  kind: MailLinkKind;
  url: string;
  /** What the sheet shows and copies: the whole address of a web link, else the mail address or number. */
  address: string;
  /** The link's text, when it says something else than the address. */
  text: string | null;
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The held link as the sheet offers it, or null for one a tap would not open
 * either (messageBodyNavigation: other schemes, a message marked as phishing).
 */
export function mailLinkOf(held: { url?: unknown; text?: unknown }, platform: string, opts: { phishingMarked: boolean }): MailLink | null {
  if (typeof held.url !== 'string') return null;
  const nav = messageBodyNavigation({ url: held.url, navigationType: 'click', isTopFrame: true }, platform, opts);
  if (nav.kind !== 'open' && nav.kind !== 'compose') return null;
  const { url } = nav;
  let kind: MailLinkKind = 'web';
  let address = url;
  if (nav.kind === 'compose') {
    kind = 'mail';
    address = parseMailtoUrl(url)?.to.join(', ') || url;
  } else if (/^(tel|sms):/i.test(url)) {
    kind = 'phone';
    address = decoded(url.replace(/^[a-z]+:/i, '').replace(/\?.*$/, ''));
  }
  const text = typeof held.text === 'string' ? held.text.trim() : '';
  const known = [url, address, url.replace(/^https?:\/\//i, '').replace(/\/$/, '')];
  return { kind, url, address, text: text && !known.includes(text) ? text : null };
}
