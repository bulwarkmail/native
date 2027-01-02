import React from 'react';
import { View, StyleSheet, Linking, NativeModules, Platform, Text, Pressable, PixelRatio, useWindowDimensions } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Image as ImageIcon, FishHook, UserCheck } from './icons';
import type { Email } from '../api/types';
import { cidForms, extractCidRefs } from '../lib/email-html';
import { messageBodyNavigation, WEBVIEW_ORIGIN_WHITELIST, type WebViewNavigationDecision } from '../lib/webview-navigation';
import { buildEmailDarkModeScript, emailDarkCanvas, emailDarkCanvasColor } from '../lib/email-dark-mode';
import { hasTruncatedDisplayedBody, pickEmailBody, selectRenderableHtml } from '../lib/email-body';
import { buildQuoteCollapseScript } from '../lib/quote-collapse';
import { bodyDocument, buildBodyDocument } from '../lib/email-body-document';
import { estimateBodyHeight, lastBodyHeight, rememberBodyHeight } from '../lib/body-heights';
import { parseMailtoUrl } from '../lib/mailto';
import { fetchInlineImageDataUri } from '../lib/email-export';
import { fetchInlineWithRetry, INLINE_IMAGE_CONCURRENCY, runWithConcurrency } from '../lib/inline-images';
import { isSenderContentTrusted, isTrustedSendersSyncOn } from '../lib/trusted-senders';
import { senderVerificationOf } from '../lib/email-headers';
import { isPhishingMarked, turnOffLinks } from '../lib/phishing-links';
import { LINK_HOLD_SCRIPT, mailLinkOf, type MailLink } from '../lib/mail-link';
import { registerPrintableBody } from '../lib/print-message';
import { LinkActionSheet } from './email/LinkActionSheet';
import { plainTextReading } from '../lib/html-to-readable-text';
import { buildMailTextSizeScript, mailTextFactor, type ReadingColumn } from '../lib/mail-reading';
import { buildPauseAnimatedImagesScript, withReducedMotion } from '../lib/mail-motion';
import { PAGE_DOM_SOURCE } from '../lib/page-dom';
import { useHasContacts } from '../lib/capabilities';
import { useSettingsStore } from '../stores/settings-store';
import { readerBlocksRemoteContent, useRemoteContentBlockedByOrg } from '../lib/remote-content-lock';
import { useContactsStore } from '../stores/contacts-store';
import { useLocaleStore } from '../stores/locale-store';
import { spacing, typography, type ThemePalette } from '../theme/tokens';
import { useShouldAnimate, useTypography } from '../theme/dynamic';
import { resolvePalette, useColors, useResolvedTheme } from '../theme/colors';
import BodyPlaceholder from './email/BodyPlaceholder';
import { perfEndAfterPaint, perfLap } from '../lib/perf-marks';
import type { RootStackParamList } from '../navigation/types';

type Nav = NativeStackNavigationProp<RootStackParamList>;

let androidWebViewWarmed = false;
let firstBodyDrawn = false;

interface EmailBodyViewProps {
  /** The message's own body, which Print in its menu takes (lib/print-message). */
  printable?: boolean;
  email: Email;
  senderEmail?: string;
  /** Owning account when the message lives in a shared/group mailbox. */
  jmapAccountId?: string;
  // The body is a native WebView, which on Android swallows horizontal touches
  // before the surrounding pager can see them. We detect a clear horizontal
  // swipe inside the page and report it here so the pager can change messages.
  // `durationMs` is how long the flick took, so the host can tell it from a
  // drag of its own scroll view that moved the page under the finger (#185).
  onSwipe?: (direction: 'prev' | 'next', durationMs?: number) => void;
  // Pinch-zoom state from inside the page: `pinching` while two fingers are
  // down, `zoomed` while the content is scaled in. The hosts use it to freeze
  // the surrounding vertical scroll / horizontal pager so a zoom gesture can't
  // scroll the pane away or switch mails.
  onZoomChange?: (zoom: { pinching: boolean; zoomed: boolean }) => void;
  /** Per-message override of the light/dark rendering (More sheet toggle). */
  themeOverride?: 'light' | 'dark' | null;
  /**
   * Replace the message's own body - used when the outer message is an empty
   * envelope around a message/rfc822 attachment or a TNEF winmail.dat and the
   * real content was extracted client-side.
   */
  bodyOverride?: { html?: string | null; text?: string | null } | null;
  /** Called once the body has loaded and reported its height (it is on screen). */
  onSettled?: () => void;
  /**
   * Until its height is known, take the space the parent leaves (the whole
   * page below the header) rather than a guessed height.
   */
  fill?: boolean;
  readingColumn?: ReadingColumn;
  /**
   * Per-message "Show as plain text" from the More sheet; null or undefined
   * follows the "Plain Text Only" setting.
   */
  plainView?: boolean | null;
  /** "Show formatted" in the plain-text note: turn the per-message view off. */
  onShowFormatted?: () => void;
}

// Image fix-ups, mirroring the webmail's post-render passes:
//  - collapse empty <td>/<div> wrappers left behind by blocked images so a
//    blocked newsletter doesn't show rows of empty cells;
//  - hide images that fail to load (dead/unreachable URLs) rather than leave
//    the engine's broken-image glyph and alt text as stray labels.
const IMG_FIXUP_SCRIPT = `
(function () {
  ${PAGE_DOM_SOURCE}
  var body = pagePart(document, 'body');
  if (!body || !pageOnce(document, 'imgFixup')) return;

  body.querySelectorAll('img[data-blocked-src]').forEach(function (img) {
    var el = img.parentElement;
    while (el && el !== body) {
      if (el.tagName === 'TD' || el.tagName === 'TH' ||
          (el.tagName === 'DIV' && el.parentElement && el.parentElement.tagName === 'TD')) {
        var hasText = (el.textContent || '').replace(/[\\s\\u00A0]+/g, '').trim();
        var hasMedia = el.querySelector('img:not([data-blocked-src]), video, canvas');
        var hasLinks = el.querySelector('a[href]');
        if (!hasText && !hasMedia && !hasLinks) {
          el.setAttribute('data-blocked-collapsed-style', el.style.cssText);
          el.style.display = 'none';
          el.style.height = '0';
          el.style.padding = '0';
          el.style.overflow = 'hidden';
        }
        break;
      }
      if (el.tagName === 'TABLE' || el.tagName === 'TR') break;
      el = el.parentElement;
    }
  });

  function hideIfBroken(img) {
    if (img.complete && img.naturalWidth === 0 && img.getAttribute('src')) {
      img.style.display = 'none';
    }
  }
  body.querySelectorAll('img').forEach(function (img) {
    if (img.hasAttribute('data-blocked-src')) return;
    if (img.complete) {
      hideIfBroken(img);
    } else {
      img.addEventListener('error', function () { img.style.display = 'none'; }, { once: true });
      img.addEventListener('load', function () { hideIfBroken(img); }, { once: true });
    }
  });
})();
`;

function buildHeightReporterScript(baseZoom: number): string {
  const safeBaseZoom = baseZoom > 0 ? Math.min(2, Math.max(0.5, baseZoom)) : 1;
  return `
(function () {
  ${PAGE_DOM_SOURCE}
  window.__rnBaseZoom = ${JSON.stringify(safeBaseZoom)};
  var MEASURE_RELEASED = 'data-bulwark-measure-released';
  // The body, taken once by its place in the tree, not by a name the mail
  // can use too.
  var bodyEl = null;
  function pageBody() {
    if (!bodyEl) bodyEl = pagePart(document, 'body');
    return bodyEl;
  }
  // One-time: wrap body contents in a block-level div we can measure reliably.
  // body.scrollHeight on Android WebView is pinned to the container viewport
  // height, so we can't trust it. A dedicated wrapper gives a deterministic
  // bounding box. It is created here, never looked up; the view injects this
  // script again after load, and that run takes it from window (__rnWrap).
  var wrapperEl = null;
  function ensureWrapper() {
    var b = pageBody();
    if (!b) return null;
    if (wrapperEl && wrapperEl.isConnected) return wrapperEl;
    var wrap = pageGlobal(window, '__rnWrap');
    if (!wrap || !wrap.isConnected || wrap.parentNode !== b) {
      wrap = pageCall(document, 'createElement', ['div']);
      wrap.style.display = 'block';
      wrap.style.width = '100%';
      wrap.style.transformOrigin = 'top left';
      while (b.firstChild) wrap.appendChild(b.firstChild);
      b.appendChild(wrap);
      window.__rnWrap = wrap;
    }
    wrapperEl = wrap;
    return wrap;
  }
  // The width available for the email content (body content-box).
  function availWidth() {
    var b = pageBody();
    var cs = window.getComputedStyle(b);
    var padL = parseFloat(cs.paddingLeft) || 0;
    var padR = parseFloat(cs.paddingRight) || 0;
    return b.clientWidth - padL - padR;
  }
  // Shared zoom state, mutated by the pinch-zoom handler injected after this
  // script. "fit" is the shrink-to-fit scale, "scale" the user's pinch factor
  // on top of it, "tx" pans the zoomed overflow into view horizontally.
  // Vertical panning needs no state here: the height reports below carry the
  // scaled height, so the surrounding native ScrollView grows and scrolls.
  var Z = window.__rnZoom = pageGlobal(window, '__rnZoom') || {
    scale: 1, tx: 0, pinching: false, fit: 1, layoutW: 0, avail: 0,
  };
  // Apply the combined fit × pinch transform using the cached layout numbers
  // (cheap — no reflow), clamping the pan so content edges pin to the viewport.
  function applyTransform(w) {
    var s = Z.fit * Z.scale;
    if (Z.scale > 1.001 || Math.abs(Z.fit - 1) > 0.001) {
      var minTx = Math.min(0, Z.avail - Z.layoutW * s);
      if (Z.tx < minTx) Z.tx = minTx;
      if (Z.tx > 0) Z.tx = 0;
      w.style.width = Z.layoutW + 'px';
      // An over-wide block in a right-to-left body overflows to the left,
      // where the top-left origin and the pan clamp don't expect it. The
      // negative right margin keeps it flush left in either direction.
      w.style.marginRight = (Z.avail - Z.layoutW) + 'px';
      w.style.transform = 'translateX(' + Z.tx + 'px) scale(' + s + ')';
    } else {
      Z.tx = 0;
      w.style.width = '100%';
      w.style.marginRight = '';
      w.style.transform = 'none';
    }
  }
  function declaredPx(el) {
    var style = nodePart(el, 'style');
    var width = String((style && style.width) || nodeCall(el, 'getAttribute', ['width']) || '').trim().replace(/px$/, '');
    return width !== '' && !isNaN(width) ? Number(width) : 0;
  }
  function shown(el) {
    var check = el.checkVisibility;
    if (typeof check === 'function') return check.call(el, { visibilityProperty: true, contentVisibilityAuto: true });
    if (window.getComputedStyle(el).visibility === 'hidden') return false;
    var closed = nodeCall(el, 'closest', ['details:not([open])']);
    while (closed) {
      var summary = nodeCall(closed, 'querySelector', [':scope > summary']);
      if (!summary || !nodeCall(summary, 'contains', [el])) return false;
      var up = nodePart(closed, 'parentElement');
      closed = up ? nodeCall(up, 'closest', ['details:not([open])']) : null;
    }
    return nodePart(el, 'offsetWidth') > 0;
  }
  function growsWhenReleased(b) {
    var els = nodeCall(b, 'querySelectorAll', ['table, img']);
    var wide = [], before = [];
    for (var i = 0; i < els.length; i++) {
      var px = declaredPx(els[i]), now = nodePart(els[i], 'offsetWidth');
      if (px > now + 1 && shown(els[i])) { wide.push(els[i]); before.push(now); }
    }
    if (!wide.length) return false;
    nodeCall(b, 'setAttribute', [MEASURE_RELEASED, '']);
    var grows = false;
    for (var j = 0; j < wide.length && !grows; j++) grows = nodePart(wide[j], 'offsetWidth') > before[j] + 1;
    nodeCall(b, 'removeAttribute', [MEASURE_RELEASED]);
    return grows;
  }
  // Shrink-to-fit: emails authored at a fixed width (e.g. 600px tables) overflow
  // a phone viewport and force horizontal scrolling. Lay the content out at its
  // natural width, then scale the whole block down so its widest element fits
  // the screen — the way native mail clients do. No sideways scrolling.
  function fitToWidth(w) {
    if (!w) return;
    // Reset to full width so wrapping content reports its true overflow extent
    // (the widest unbreakable element) rather than a previously-scaled box.
    w.style.width = '100%';
    w.style.marginRight = '';
    var b = pageBody();
    nodeCall(b, 'setAttribute', [MEASURE_RELEASED, '']);
    var lifted = availWidth();
    nodeCall(b, 'removeAttribute', [MEASURE_RELEASED]);
    var column = availWidth();
    if (lifted > column + 1 && (w.scrollWidth > column + 1 || growsWhenReleased(b))) nodeCall(b, 'setAttribute', [MEASURE_RELEASED, '']);
    var avail = availWidth();
    if (avail <= 0) return;
    var rawBase = pageGlobal(window, '__rnBaseZoom');
    var z = (typeof rawBase === 'number' && rawBase > 0) ? Math.min(2, Math.max(0.5, rawBase)) : 1;
    if (Math.abs(z - 1) < 0.001) {
      var content = w.scrollWidth;
      Z.avail = avail;
      Z.layoutW = content > avail + 1 ? content : avail;
      Z.fit = avail / Z.layoutW;
    } else {
      var virtualW = avail / z;
      w.style.width = Math.round(virtualW) + 'px';
      var content = w.scrollWidth;
      var layoutW = Math.max(content, virtualW);
      Z.avail = avail;
      Z.layoutW = layoutW;
      Z.fit = z < 1 ? avail / layoutW : (content > virtualW + 1 ? (avail / content) * z : avail / virtualW);
    }
    applyTransform(w);
  }
  function measure() {
    var w = ensureWrapper();
    if (!w) return 0;
    // While a pinch is in flight only re-apply the transform — a full re-fit
    // resets the wrapper width and would thrash layout on every frame.
    if (Z.pinching) applyTransform(w);
    else fitToWidth(w);
    // getBoundingClientRect reflects the applied transform, so r.height is the
    // already-scaled visual height of the content.
    var r = w.getBoundingClientRect();
    var b = pageBody();
    var cs = window.getComputedStyle(b);
    var padTop = parseFloat(cs.paddingTop) || 0;
    var padBottom = parseFloat(cs.paddingBottom) || 0;
    // r.height is the wrapper's own content-box height.
    // r.top already includes body's padding-top (rects are viewport-relative),
    // so we only need to add padding-bottom + padding-top once.
    return Math.ceil(r.height + padTop + padBottom);
  }
  function report() {
    try {
      var h = measure();
      if (h > 0 && window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(String(h + 8));
      }
    } catch (e) {}
  }
  // Measure only after layout has settled: two animation frames ensures style
  // recalc + layout + paint are complete, and fonts.ready waits for webfont
  // metrics to apply (text wraps can differ significantly before fonts load).
  function reportWhenReady() {
    var go = function () {
      requestAnimationFrame(function () {
        requestAnimationFrame(report);
      });
    };
    var fonts = pagePart(document, 'fonts');
    if (fonts && fonts.ready && typeof fonts.ready.then === 'function') {
      fonts.ready.then(go).catch(go);
    } else {
      go();
    }
  }
  function scheduleReports() {
    reportWhenReady();
    // Follow-up re-measures: late-arriving images / async layout shifts.
    [120, 300, 700, 1500, 3000].forEach(function (t) { setTimeout(report, t); });
  }
  if (pagePart(document, 'readyState') === 'complete') scheduleReports();
  else {
    window.addEventListener('load', scheduleReports);
    pageCall(document, 'addEventListener', ['DOMContentLoaded', reportWhenReady]);
  }
  // The view injects this script again after load: the observers and image
  // listeners go on once per document (each extra set measured the whole
  // page again on every change), as soon as there is a body to watch.
  if (pageBody() && pageOnce(document, 'heightObservers')) {
    try {
      var ro = new ResizeObserver(report);
      var root = pagePart(document, 'documentElement');
      if (root) ro.observe(root);
      ro.observe(pageBody());
    } catch (e) {}
    try {
      var mo = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          // Ignore the style mutations fitToWidth() applies to the wrapper itself,
          // otherwise scaling would re-trigger a measure and loop indefinitely.
          var rec = records[i];
          if (rec.target === wrapperEl && rec.type === 'attributes') continue;
          if (rec.type === 'attributes' && rec.attributeName === MEASURE_RELEASED) continue;
          report();
          return;
        }
      });
      mo.observe(pageBody(), { childList: true, subtree: true, attributes: true, characterData: true });
    } catch (e) {}
    try {
      Array.prototype.forEach.call(pageCall(document, 'querySelectorAll', ['img']), function (img) {
        if (!img.complete) img.addEventListener('load', report);
        img.addEventListener('error', report);
      });
    } catch (e) {}
  }
  // Hooks for the pinch-zoom handler script.
  window.__rnApplyZoom = function () { var w = ensureWrapper(); if (w) applyTransform(w); };
  window.__rnReport = report;
  true;
})();
`;
}

// Detect a clear horizontal flick inside the WebView and report it. Uses
// capture-phase, passive listeners so it never blocks vertical scrolling, text
// selection, or link taps — it only reacts to a quick, horizontal-dominant
// gesture on release. Guarded so re-injection (onLoadEnd) is a no-op.
const SWIPE_DETECTOR = `
(function () {
  ${PAGE_DOM_SOURCE}
  if (pageGlobal(window, '__rnSwipeInit') === true) return;
  window.__rnSwipeInit = true;
  var x0 = 0, y0 = 0, t0 = 0, maxAbsDy = 0, tracking = false;
  pageCall(document, 'addEventListener', ['touchstart', function (e) {
    if (e.touches.length !== 1) { tracking = false; return; }
    var t = e.touches[0];
    x0 = t.clientX; y0 = t.clientY; t0 = Date.now(); maxAbsDy = 0; tracking = true;
  }, { passive: true, capture: true }]);
  pageCall(document, 'addEventListener', ['touchmove', function (e) {
    if (!tracking || e.touches.length !== 1) { tracking = false; return; }
    var t = e.touches[0];
    var d = Math.abs(t.clientY - y0);
    if (d > maxAbsDy) maxAbsDy = d;
  }, { passive: true, capture: true }]);
  pageCall(document, 'addEventListener', ['touchcancel', function () {
    tracking = false;
  }, { passive: true, capture: true }]);
  pageCall(document, 'addEventListener', ['touchend', function (e) {
    if (!tracking) return;
    tracking = false;
    // While the content is pinch-zoomed, horizontal flicks pan the zoomed
    // content — never switch mails.
    var zoom = pageGlobal(window, '__rnZoom');
    if (zoom && (zoom.pinching || zoom.scale > 1.001 || zoom.layoutW * zoom.fit * zoom.scale > zoom.avail + 1)) return;
    var t = e.changedTouches[0];
    if (!t) return;
    var dx = t.clientX - x0, dy = t.clientY - y0, dt = Date.now() - t0;
    var vertical = Math.max(Math.abs(dy), maxAbsDy);
    if (dt < 700 && Math.abs(dx) > 55 && Math.abs(dx) > vertical * 1.8) {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'swipe', dir: dx < 0 ? 'next' : 'prev', ms: dt }));
      }
    }
  }, { passive: true, capture: true }]);
  true;
})();
`;

// Pinch zoom + pan for the email content, driven entirely in the page: native
// WebView zoom can't work here because the WebView is auto-height inside a
// native ScrollView (viewport meta pins it to scale 1). A two-finger pinch
// scales the measured wrapper (on top of the shrink-to-fit scale the height
// reporter maintains) anchored at the fingers' horizontal midpoint; while
// zoomed, one-finger horizontal drags pan via translateX and vertical drags
// still scroll the surrounding ScrollView, which sees the scaled height
// through the regular height reports. Pinch moves call preventDefault so the
// engine consumes the gesture and Android parents don't intercept it; `zoom`
// messages let the RN side freeze the pane scroll / pager as a second guard.
const PINCH_ZOOM = `
(function () {
  ${PAGE_DOM_SOURCE}
  if (pageGlobal(window, '__rnPinchInit') === true) return;
  window.__rnPinchInit = true;
  var Z = window.__rnZoom = pageGlobal(window, '__rnZoom') || {
    scale: 1, tx: 0, pinching: false, fit: 1, layoutW: 0, avail: 0,
  };
  var MAX_ZOOM = 4;
  var pinch = null; // { d0, s0, cx0, tx0 }
  var pan = null;   // { x0, tx0 }
  var rafPending = false;

  function post(msg) {
    if (window.ReactNativeWebView) {
      window.ReactNativeWebView.postMessage(JSON.stringify(msg));
    }
  }
  // The height reporter's hooks on window: __rnApplyZoom and __rnReport.
  function hook(name) {
    var fn = pageGlobal(window, name);
    if (typeof fn === 'function') fn();
  }
  function apply() {
    hook('__rnApplyZoom');
  }
  // Height reports are rAF-throttled during the gesture so the RN container
  // keeps up with the growing content without re-measuring on every move.
  function scheduleReport() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function () {
      rafPending = false;
      hook('__rnReport');
    });
  }
  function originX() {
    var b = pagePart(document, 'body');
    var cs = window.getComputedStyle(b);
    return nodeCall(b, 'getBoundingClientRect', []).left + nodePart(b, 'clientLeft') + (parseFloat(cs.paddingLeft) || 0);
  }
  function dist(t0, t1) {
    var dx = t1.clientX - t0.clientX, dy = t1.clientY - t0.clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  pageCall(document, 'addEventListener', ['touchstart', function (e) {
    if (e.touches.length === 2) {
      var t0 = e.touches[0], t1 = e.touches[1];
      var ox = originX();
      pinch = {
        d0: dist(t0, t1) || 1,
        s0: Z.scale,
        cx0: (t0.clientX + t1.clientX) / 2 - ox,
        tx0: Z.tx,
        ox: ox,
      };
      pan = null;
      if (!Z.pinching) {
        Z.pinching = true;
        post({ type: 'zoom', pinching: true, scale: Z.scale });
      }
      e.preventDefault();
    } else if (e.touches.length === 1 && (Z.scale > 1.001 || Z.layoutW * Z.fit * Z.scale > Z.avail + 1)) {
      pan = { x0: e.touches[0].clientX, tx0: Z.tx };
    } else {
      pan = null;
    }
  }, { passive: false, capture: true }]);

  pageCall(document, 'addEventListener', ['touchmove', function (e) {
    if (pinch && e.touches.length === 2) {
      e.preventDefault();
      var t0 = e.touches[0], t1 = e.touches[1];
      var z = pinch.s0 * (dist(t0, t1) / pinch.d0);
      if (z < 1) z = 1;
      if (z > MAX_ZOOM) z = MAX_ZOOM;
      // Keep the content under the fingers' midpoint stationary horizontally:
      // the wrapper-local point that started under cx0 must map back to the
      // current midpoint at the new scale. (applyTransform clamps the result.)
      var cx = (t0.clientX + t1.clientX) / 2 - pinch.ox;
      var local = (pinch.cx0 - pinch.tx0) / (Z.fit * pinch.s0);
      Z.scale = z;
      Z.tx = cx - local * (Z.fit * z);
      apply();
      scheduleReport();
    } else if (pan && e.touches.length === 1 && (Z.scale > 1.001 || Z.layoutW * Z.fit * Z.scale > Z.avail + 1)) {
      // No preventDefault: vertical-dominant drags must keep scrolling the
      // native ScrollView around the WebView. Horizontal-dominant drags stay
      // inside the WebView and pan here.
      Z.tx = pan.tx0 + (e.touches[0].clientX - pan.x0);
      apply();
    }
  }, { passive: false, capture: true }]);

  function onTouchEnd(e) {
    if (pinch && e.touches.length < 2) {
      pinch = null;
      // Snap back to the fitted layout when the pinch ends near scale 1.
      if (Z.scale < 1.02) { Z.scale = 1; Z.tx = 0; }
      Z.pinching = false;
      apply();
      hook('__rnReport');
      post({ type: 'zoom', pinching: false, scale: Z.scale });
      // A finger left on screen continues as a pan.
      if (e.touches.length === 1 && (Z.scale > 1.001 || Z.layoutW * Z.fit * Z.scale > Z.avail + 1)) {
        pan = { x0: e.touches[0].clientX, tx0: Z.tx };
      }
    }
    if (e.touches.length === 0) pan = null;
  }
  pageCall(document, 'addEventListener', ['touchend', onTouchEnd, { passive: true, capture: true }]);
  pageCall(document, 'addEventListener', ['touchcancel', onTouchEnd, { passive: true, capture: true }]);
  true;
})();
`;

export default function EmailBodyView({
  email, senderEmail, jmapAccountId, onSwipe, onZoomChange, themeOverride, bodyOverride, onSettled, fill, readingColumn,
  plainView: plainViewOverride, onShowFormatted, printable = false,
}: EmailBodyViewProps) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const navigation = useNavigation<Nav>();
  const externalContentPolicy = useSettingsStore((s) => s.externalContentPolicy);
  // No third-party traffic (webmail #903), or the organisation locked
  // External content to "block": remote content never loads, whatever the
  // setting or trust says, and nothing offers to load it.
  const remoteBlockedByOrg = useRemoteContentBlockedByOrg();
  const isSenderTrusted = useSettingsStore((s) => s.isSenderTrusted);
  const addTrustedSender = useSettingsStore((s) => s.addTrustedSender);
  const trustedSendersAddressBook = useSettingsStore((s) => s.trustedSendersAddressBook);
  const hasContacts = useHasContacts();
  const syncTrustedSenders = isTrustedSendersSyncOn(trustedSendersAddressBook, hasContacts);
  const emailAlwaysLightMode = useSettingsStore((s) => s.emailAlwaysLightMode);
  const plainTextFont = useSettingsStore((s) => s.plainTextFont);
  // The reading font reaches a plain-text body ("Same as above"), as in the
  // webmail; HTML mail keeps the sender's fonts.
  const appFont = useSettingsStore((s) => s.appFont);
  const messageSpacing = useSettingsStore((s) => s.messageSpacing);
  const plainTextMode = useSettingsStore((s) => s.plainTextMode);
  const messageZoom = useSettingsStore((s) => s.messageZoom);
  // Body text follows the app's text size and the system font scale (webmail
  // c07ba1a37); it was fixed at 14 px. The app's factor is read off its
  // scaled body style, so it follows whatever steps the text size setting has.
  const dyn = useTypography();
  const textFactor = mailTextFactor(dyn.body.fontSize / typography.body.fontSize, PixelRatio.getFontScale());
  const plainTextFactor = messageZoom === 100
    ? textFactor
    : Math.min(3, Math.max(0.5, Math.round(textFactor * (messageZoom / 100) * 100) / 100));
  // Reduce motion (the system setting, or the app's animations switch) holds
  // inside mail too: CSS animations stop and animated images pause behind a
  // Play button (webmail 24a13cc1f, bb7869798).
  const reduceMotion = !useShouldAnimate();
  const trustedSenderEmails = useContactsStore((s) => s.trustedSenderEmails);
  const trustedSendersLoaded = useContactsStore((s) => s.trustedSendersLoaded);
  const loadTrustedSendersBook = useContactsStore((s) => s.loadTrustedSendersBook);
  const addToTrustedSendersBook = useContactsStore((s) => s.addToTrustedSendersBook);
  const resolvedTheme = useResolvedTheme();

  // Passively load the dedicated "Trusted Senders" address book once so its
  // entries (synced across devices) feed the external-content trust check. We
  // do not create the book here — it is created lazily when a sender is trusted.
  React.useEffect(() => {
    if (syncTrustedSenders && !trustedSendersLoaded) void loadTrustedSendersBook(false);
  }, [syncTrustedSenders, trustedSendersLoaded, loadTrustedSendersBook]);
  // Most marketing email is authored against a white background, and some
  // people prefer it as sent. With this flag the user opts to render
  // emails on a light surface even while the rest of the app is dark; the
  // per-message toggle in the More sheet overrides both.
  const renderAsDark = themeOverride
    ? themeOverride === 'dark'
    : !emailAlwaysLightMode && resolvedTheme === 'dark';

  // RFC 8621 §4.1.4: an HTML-only message exposes the same part in textBody
  // and htmlBody, so the text part is only an alternative when its partId
  // differs (native #46). `pickEmailBody` routes by part type and id.
  const picked = React.useMemo(() => {
    if (bodyOverride) return { html: bodyOverride.html ?? null, text: bodyOverride.text ?? null };
    return pickEmailBody(email);
  }, [email, bodyOverride]);
  const formattedHtml = React.useMemo(() => selectRenderableHtml(picked), [picked]);
  // HTML mail as plain text: "Plain Text Only" for every message, or the More
  // sheet's per-message switch. The message's own text part when it has one,
  // else a readable conversion that keeps link targets and image alt text
  // (webmail 1e929b0a9). A plain-text view loads nothing remote, so the
  // external-content banner goes too.
  const plainView = plainViewOverride ?? plainTextMode;
  const plainText = React.useMemo(
    () => (plainView ? plainTextReading({ html: formattedHtml, text: picked.text }) : null),
    [plainView, formattedHtml, picked.text],
  );
  const rawHtml = plainText !== null ? null : formattedHtml;
  const text = plainText ?? picked.text;
  // A From address the server's checks don't back may be forged: neither
  // honour an earlier "Always trust" for it nor offer one, or a forgery of a
  // trusted sender would load remote content (and trusting it would let the
  // next forgery do the same).
  const unverifiedSender = React.useMemo(
    () => senderVerificationOf(email) !== null,
    [email.headers, email.from],
  );
  const trusted = !unverifiedSender && isSenderContentTrusted(senderEmail, {
    isLocallyTrusted: isSenderTrusted,
    syncEnabled: syncTrustedSenders,
    trustedBookEmails: trustedSenderEmails,
  });

  // One-time override: user tapped "Load images" for this email only.
  const [allowOnce, setAllowOnce] = React.useState(false);
  React.useEffect(() => {
    setAllowOnce(false);
  }, [email.id]);

  // Policy-driven gate (like the webmail's `externalBlocked`): the strict CSP
  // is in effect whenever the policy is not "allow" and the sender is not
  // trusted, regardless of what the detection pass finds - the pass only
  // drives the banner and the placeholder swap.
  const shouldBlock =
    !!rawHtml && readerBlocksRemoteContent({ blockedByOrg: remoteBlockedByOrg, trusted, allowOnce, externalContentPolicy });

  // The WebView's height: what the page reported, else the height this body
  // had the last time it was shown, else (see `fill`) an estimate. Never a
  // fixed strip that then grows in steps.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const heightKey = `${jmapAccountId ?? ''}|${email.id}${readingColumn ? `|${readingColumn}` : ''}|z${messageZoom}`;
  const [measured, setMeasured] = React.useState<{ key: string; height: number } | null>(null);
  const knownHeight = measured?.key === heightKey
    ? measured.height
    : lastBodyHeight(heightKey, windowWidth);
  // A pinch-zoomed page reports its scaled height; that is not one to keep.
  const zoomedRef = React.useRef(false);
  const [cidMap, setCidMap] = React.useState<Record<string, string>>({});
  const webviewRef = React.useRef<WebView>(null);
  const settledRef = React.useRef(false);

  React.useEffect(() => {
    // Keep the empty map it started with: a new object would rebuild the
    // document (sanitise the body) a second time on every mount.
    setCidMap((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    settledRef.current = false;
  }, [email.id]);

  React.useEffect(() => {
    if (!rawHtml || !email.attachments?.length) return;
    const refs = extractCidRefs(rawHtml);
    if (refs.length === 0) return;

    const byCid = new Map<string, { blobId: string; type: string; name?: string; size?: number }>();
    for (const att of email.attachments) {
      if (!att.cid || !att.blobId) continue;
      byCid.set(att.cid.replace(/^<|>$/g, ''), att);
    }
    const toFetch = refs
      .map((ref) => ({ ref, att: cidForms(ref).map((id) => byCid.get(id)).find(Boolean) }))
      .filter((x): x is { ref: string; att: NonNullable<ReturnType<typeof byCid.get>> } => !!x.att);
    if (toFetch.length === 0) return;

    let cancelled = false;
    void (async () => {
      const next: Record<string, string> = {};
      await runWithConcurrency(toFetch, INLINE_IMAGE_CONCURRENCY, async ({ ref, att }) => {
        if (cancelled) return;
        try {
          const uri = await fetchInlineWithRetry(() => fetchInlineImageDataUri(att, jmapAccountId));
          if (cancelled || !uri) return;
          next[ref] = uri;
        } catch (err) {
          console.warn('[EmailBodyView] cid fetch failed', ref, err);
        }
      });
      if (!cancelled && Object.keys(next).length > 0) {
        setCidMap((prev) => ({ ...prev, ...next }));
      }
    })();
    return () => { cancelled = true; };
  }, [rawHtml, email.attachments, jmapAccountId]);

  const quoteLabels = React.useMemo(() => ({
    show: t('email_viewer.show_quoted_text', 'Show quoted text'),
    hide: t('email_viewer.hide_quoted_text', 'Hide quoted text'),
  }), [t]);

  // Sanitised and wrapped once per message, body and settings, and reused
  // when the same body mounts again (lib/email-body-document).
  const emptyLabel = t('email_viewer.no_body_content', '(No body content available)');
  // A plain-text body in a dark app theme takes the theme's colours, not a
  // fixed #0a0a0a. Only while the app itself is dark: a single message
  // switched to dark in a light app has no dark palette to borrow.
  const plainDarkColors = React.useMemo(
    () => (resolvedTheme === 'dark' ? { background: c.background, text: c.text, link: c.textLink } : undefined),
    [resolvedTheme, c.background, c.text, c.textLink],
  );
  const activeThemeId = useSettingsStore((s) => s.activeThemeId);
  const darkCanvas = resolvePalette('dark', activeThemeId).background;
  const prepared = React.useMemo(() => bodyDocument({
    key: `${jmapAccountId ?? ''}|${email.id}`,
    rawHtml,
    text: text ?? email.preview ?? '',
    emptyLabel,
    blockRemoteImages: shouldBlock,
    cidMap,
    isDark: renderAsDark,
    darkCanvas,
    messageSpacing,
    plainTextFont,
    quoteLabels,
    textFactor: rawHtml ? textFactor : plainTextFactor,
    plainDarkColors,
    appFont,
    readingColumn,
  }), [
    jmapAccountId, email.id, rawHtml, text, email.preview, emptyLabel, shouldBlock, cidMap, renderAsDark, darkCanvas,
    messageSpacing, plainTextFont, quoteLabels, textFactor, plainTextFactor, plainDarkColors, appFont, readingColumn,
  ]);

  // Reported as phishing ($phishing, on this device or elsewhere): every
  // link is turned off and a banner says so (webmail 50f95f446).
  const phishingMarked = isPhishingMarked(email);
  const linksOff = React.useMemo(() => ({
    title: t('phishing_report.link_off', 'link turned off'),
    note: t('phishing_report.link_off_note', '(link turned off)'),
  }), [t]);
  const source = React.useMemo(() => {
    const html = reduceMotion && prepared.isHtml ? withReducedMotion(prepared.html) : prepared.html;
    return { html: phishingMarked ? turnOffLinks(html, linksOff) : html };
  }, [prepared.html, prepared.isHtml, reduceMotion, phishingMarked, linksOff]);
  const [heldLink, setHeldLink] = React.useState<MailLink | null>(null);

  // Print (#248) takes this body as it is on show, on white and with quoted
  // text unfolded: what is blocked here stays blocked there.
  const printBody = React.useCallback(() => {
    const html = buildBodyDocument({
      key: '',
      rawHtml,
      text: text ?? email.preview ?? '',
      emptyLabel,
      blockRemoteImages: shouldBlock,
      cidMap,
      isDark: false,
      messageSpacing,
      plainTextFont,
      quoteLabels: null,
      appFont,
    }).html;
    return phishingMarked ? turnOffLinks(html, linksOff) : html;
  }, [rawHtml, text, email.preview, emptyLabel, shouldBlock, cidMap, messageSpacing, plainTextFont, appFont, phishingMarked, linksOff]);
  React.useEffect(
    () => (printable ? registerPrintableBody(email.id, jmapAccountId, printBody) : undefined),
    [printable, email.id, jmapAccountId, printBody],
  );

  const [webviewGen, setWebviewGen] = React.useState(0);
  const [waitingForFirstBody, setWaitingForFirstBody] = React.useState(!firstBodyDrawn);
  const firstBodyShown = React.useCallback(() => {
    firstBodyDrawn = true;
    setWaitingForFirstBody(false);
  }, []);
  const retriedRenderRef = React.useRef<string | null>(null);
  const renderKey = `${email.id}:${source.html.length}:${source.html.slice(0, 64)}`;
  // iOS ends the process of a page whenever it needs the memory, so a
  // message that had been on screen for a while is loaded again each time.
  const loadedAtRef = React.useRef(0);
  const handleRenderProcessGone = React.useCallback(() => {
    const stoodAWhile = Platform.OS === 'ios' && loadedAtRef.current > 0 && Date.now() - loadedAtRef.current > 5000;
    loadedAtRef.current = 0;
    if (retriedRenderRef.current === renderKey && !stoodAWhile) return;
    retriedRenderRef.current = renderKey;
    setWebviewGen((g) => g + 1);
  }, [renderKey]);
  const ensureAndroidWebViewPainted = React.useCallback(() => {
    if (Platform.OS !== 'android' || androidWebViewWarmed) return;
    if (NativeModules.BulwarkWebView?.isWarmedUp?.() === true) {
      androidWebViewWarmed = true;
      return;
    }
    // Cold-start notification tap or deep link opened before idle warm-up
    // finished: remount once on the now-warm Chromium process using the
    // cached document and height so the first frame paints without scrolling.
    androidWebViewWarmed = true;
    setWebviewGen((g) => g + 1);
  }, []);
  const pauseLabels = React.useMemo(() => ({
    play: t('email_viewer.play_animation', 'Play animation'),
    pause: t('email_viewer.pause_animation', 'Pause animation'),
  }), [t]);
  const darkSurface = prepared.recolorDark ? { backgroundColor: emailDarkCanvasColor(darkCanvas) } : undefined;
  const showBanner = shouldBlock && prepared.blockedExternal;
  // Still cut off after the API's larger refetch (or the refetch failed).
  const showTruncated = !bodyOverride && hasTruncatedDisplayedBody(email);

  // An HTML body shown dark has its colours rewritten after layout (webmail
  // applyEmailDarkMode): decided once by prepareEmailHtml, whose head hides
  // the body until this pass ran. It comes after the quote toggle and the
  // Play buttons exist, so those are converted too, as in the webmail. Only
  // with remote content allowed may a remote image be fetched again to look
  // at its pixels.
  const baseZoom = messageZoom / 100;
  const injectedJs = React.useMemo(
    () =>
      (prepared.isHtml ? buildMailTextSizeScript(textFactor) : '')
      + (prepared.isHtml ? buildQuoteCollapseScript(quoteLabels) : '')
      + (prepared.isHtml ? IMG_FIXUP_SCRIPT : '')
      + (prepared.isHtml && reduceMotion ? buildPauseAnimatedImagesScript(pauseLabels) : '')
      + (prepared.recolorDark ? buildEmailDarkModeScript({ remoteContentAllowed: !shouldBlock, canvas: emailDarkCanvas(darkCanvas), ownDarkStyles: prepared.hasNativeDark }) : '')
      + buildHeightReporterScript(baseZoom) + SWIPE_DETECTOR + PINCH_ZOOM + LINK_HOLD_SCRIPT,
    [prepared.isHtml, prepared.recolorDark, shouldBlock, darkCanvas, quoteLabels, textFactor, reduceMotion, pauseLabels, baseZoom, prepared.hasNativeDark],
  );

  React.useEffect(() => {
    if (!prepared.isHtml) return;
    webviewRef.current?.injectJavaScript(
      `window.__rnBaseZoom = ${JSON.stringify(baseZoom)}; if (typeof window.__rnReport === 'function') window.__rnReport(); true;`,
    );
  }, [prepared.isHtml, baseZoom]);

  // Performance harness: how much of opening a message is the WebView.
  React.useEffect(() => { perfLap('open-message', 'body-mounted'); }, []);

  const onMessage = (e: WebViewMessageEvent) => {
    const data = e.nativeEvent.data;
    // The body reported its size: it is laid out (performance harness).
    perfEndAfterPaint('open-message');
    // Swipe/zoom messages arrive as JSON; the height reporter posts a bare number.
    if (data.charCodeAt(0) === 123 /* '{' */) {
      try {
        const msg = JSON.parse(data);
        if (msg.type === 'swipe' && (msg.dir === 'prev' || msg.dir === 'next')) {
          onSwipe?.(msg.dir, typeof msg.ms === 'number' ? msg.ms : undefined);
        } else if (msg.type === 'link') {
          setHeldLink(mailLinkOf(msg, Platform.OS, { phishingMarked }));
        } else if (msg.type === 'zoom') {
          zoomedRef.current = !!msg.pinching || (typeof msg.scale === 'number' && msg.scale > 1.01);
          onZoomChange?.({
            pinching: !!msg.pinching,
            zoomed: typeof msg.scale === 'number' && msg.scale > 1.01,
          });
        }
      } catch { /* ignore malformed */ }
      return;
    }
    const parsed = parseInt(data, 10);
    if (Number.isNaN(parsed) || parsed <= 0) return;
    setMeasured((prev) => (
      prev?.key === heightKey && Math.abs(parsed - prev.height) < 2 ? prev : { key: heightKey, height: parsed }
    ));
    if (!zoomedRef.current) rememberBodyHeight(heightKey, windowWidth, parsed);
    firstBodyShown();
    if (!settledRef.current) {
      settledRef.current = true;
      ensureAndroidWebViewPainted();
      onSettled?.();
    }
  };

  const estimate = React.useMemo(
    () => estimateBodyHeight({ isHtml: prepared.isHtml, text: text ?? email.preview, width: windowWidth, windowHeight }),
    [prepared.isHtml, text, email.preview, windowWidth, windowHeight],
  );
  const containerSize = knownHeight !== undefined
    ? { height: knownHeight }
    : fill ? styles.webContainerFill : { height: estimate };

  const onLoadImages = () => setAllowOnce(true);
  const onTrustSender = () => {
    if (senderEmail) {
      // Keep the local allow-list for instant effect, and file the sender in
      // the server-side "Trusted Senders" address book (synced across
      // devices) unless the user turned that off.
      addTrustedSender(senderEmail);
      if (syncTrustedSenders) {
        void addToTrustedSendersBook(senderEmail).catch(() => {});
      }
      setAllowOnce(true);
    }
  };

  // mailto: links inside the body open the app's own composer with the parsed
  // recipients/subject/body rather than the OS mail handler (webmail 1.8.1).
  const openMailto = (url: string) => {
    const fields = parseMailtoUrl(url, { forComposer: true });
    if (!fields) return;
    navigation.navigate('Compose', {
      prefillTo: fields.to.map((address) => ({ email: address })),
      prefillCc: fields.cc.length > 0 ? fields.cc.map((address) => ({ email: address })) : undefined,
      prefillBcc: fields.bcc.length > 0 ? fields.bcc.map((address) => ({ email: address })) : undefined,
      prefillSubject: fields.subject,
      prefillBody: fields.body,
    });
  };

  // A link that was tapped, or opened from its sheet, once it passed the checks.
  const follow = (nav: WebViewNavigationDecision) => {
    if (nav.kind === 'compose') openMailto(nav.url);
    else if (nav.kind === 'open') void Linking.openURL(nav.url).catch(() => undefined);
  };

  return (
    <View style={[styles.wrapper, fill && styles.wrapperFill]}>
      {phishingMarked && (
        <View style={styles.phishingBanner} accessibilityRole="alert" testID="phishing-mark-banner">
          <FishHook size={16} color={c.error} />
          <Text style={styles.phishingText}>
            {t('phishing_report.banner', 'You reported this message as phishing. Its links are turned off.')}
          </Text>
        </View>
      )}
      {plainText !== null && (
        <View style={styles.plainNote}>
          <Text style={styles.bannerText}>
            {t('email_viewer.shown_as_plain_text', 'This message is shown as plain text.')}
          </Text>
          {onShowFormatted && (
            <Pressable onPress={onShowFormatted} hitSlop={8} accessibilityRole="button">
              <Text style={styles.plainNoteLink}>{t('email_viewer.show_formatted', 'Show formatted')}</Text>
            </Pressable>
          )}
        </View>
      )}
      {showBanner && (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>
            {remoteBlockedByOrg
              ? t('third_party.remote_content_blocked', "Your organisation blocks content from other servers, so remote pictures in this message aren't shown.")
              : t('email_viewer.external_content_warning', 'Images and external content have been blocked')}
          </Text>
          {!remoteBlockedByOrg && <View style={styles.bannerActions}>
            {externalContentPolicy === 'ask' && (
              <Pressable style={styles.bannerButton} onPress={onLoadImages} hitSlop={8}>
                <ImageIcon size={14} color={c.textSecondary} />
                <Text style={styles.bannerButtonText}>{t('email_viewer.load_external_content', 'Load images')}</Text>
              </Pressable>
            )}
            {senderEmail && !unverifiedSender ? (
              <Pressable style={styles.bannerButton} onPress={onTrustSender} hitSlop={8}>
                <UserCheck size={14} color={c.textSecondary} />
                <Text style={styles.bannerButtonText}>{t('email_viewer.trust_sender', 'Always trust this sender')}</Text>
              </Pressable>
            ) : null}
          </View>}
        </View>
      )}
      {showTruncated && (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>
            {t('email_viewer.body_truncated', 'This message is too large to show in full.')}
          </Text>
        </View>
      )}

      <View style={[styles.webContainer, containerSize, darkSurface]}>
        <WebView
          key={prepared.isHtml ? `${webviewGen}:${textFactor}` : webviewGen}
          ref={webviewRef}
          originWhitelist={WEBVIEW_ORIGIN_WHITELIST}
          source={source}
          javaScriptEnabled
          injectedJavaScript={injectedJs}
          onMessage={onMessage}
          onLoadEnd={() => {
            perfLap('open-message', 'webview-loaded');
            loadedAtRef.current = Date.now();
            // A (re)load resets the page's zoom state to 1 — drop any host-side
            // scroll locks so they can't go stale (e.g. cid images arriving
            // reload the source mid-zoom).
            zoomedRef.current = false;
            onZoomChange?.({ pinching: false, zoomed: false });
            // Re-inject after load to cover Android cases where
            // `injectedJavaScript` runs too early to see the final layout. Every
            // pass guards itself so running it again here is a no-op once the
            // body has been processed.
            setTimeout(() => {
              webviewRef.current?.injectJavaScript(injectedJs);
              ensureAndroidWebViewPainted();
              firstBodyShown();
            }, 50);
          }}
          scrollEnabled={false}
          // Native Android zoom would scale the viewport inside the fixed-size
          // container; pinch zoom is implemented in the page instead.
          setBuiltInZoomControls={false}
          // The system font size is part of textFactor; Android's WebView
          // would scale the text by it a second time.
          textZoom={100}
          showsVerticalScrollIndicator={false}
          showsHorizontalScrollIndicator={false}
          setSupportMultipleWindows={false}
          thirdPartyCookiesEnabled={false}
          sharedCookiesEnabled={false}
          domStorageEnabled={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          allowsBackForwardNavigationGestures={false}
          incognito
          cacheEnabled={false}
          mixedContentMode="never"
          overScrollMode="never"
          onRenderProcessGone={handleRenderProcessGone}
          onContentProcessDidTerminate={handleRenderProcessGone}
          style={[styles.webview, Platform.OS === 'android' && { opacity: 0.99 }]}
          containerStyle={styles.webviewContainer}
          // A long press on a link opens the app's sheet, not iOS's preview.
          allowsLinkPreview={false}
          onShouldStartLoadWithRequest={(request) => {
            // Every navigation reaches this handler (WEBVIEW_ORIGIN_WHITELIST):
            // only the initial document loads, and a tapped link opens
            // through the app's own checks.
            const nav = messageBodyNavigation(request, Platform.OS, { phishingMarked });
            follow(nav);
            return nav.kind === 'load';
          }}
        />
        {waitingForFirstBody && <BodyPlaceholder style={StyleSheet.absoluteFill} />}
      </View>
      <LinkActionSheet
        link={heldLink}
        onClose={() => setHeldLink(null)}
        onOpen={(url) => follow(messageBodyNavigation(
          { url, navigationType: 'click', isTopFrame: true }, Platform.OS, { phishingMarked },
        ))}
      />
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  wrapper: { width: '100%' },
  wrapperFill: { flexGrow: 1 },
  banner: {
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    backgroundColor: c.surfaceHover,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  bannerText: {
    ...typography.caption,
    color: c.textMuted,
  },
  phishingBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    backgroundColor: c.errorBg,
    borderBottomWidth: 1,
    borderBottomColor: c.errorBorder,
  },
  phishingText: {
    ...typography.caption,
    flex: 1,
    color: c.error,
    fontWeight: '600',
  },
  bannerActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.md,
  },
  bannerButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 32,
  },
  bannerButtonText: {
    ...typography.caption,
    color: c.textSecondary,
  },
  plainNote: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },
  plainNoteLink: {
    ...typography.caption,
    color: c.primary,
    textDecorationLine: 'underline',
  },
  webContainer: {
    width: '100%',
    backgroundColor: 'transparent',
    ...(Platform.OS === 'android' ? { direction: 'ltr' as const } : null),
    ...(Platform.OS === 'ios' ? { overflow: 'hidden' as const } : null),
  },
  webContainerFill: { flexGrow: 1, minHeight: 120 },
  webview: {
    backgroundColor: 'transparent',
    flex: 1,
  },
  webviewContainer: {
    backgroundColor: 'transparent',
  },
  });
}
