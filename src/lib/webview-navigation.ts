/**
 * Navigation decisions for the app's WebViews.
 *
 * react-native-webview only asks `onShouldStartLoadWithRequest` about URLs
 * whose origin passes `originWhitelist`. Any other URL never reaches the
 * handler: the library hands it straight to `Linking.openURL` (see
 * `createOnShouldStartLoadWithRequest` in its WebViewShared.tsx). A narrow
 * list such as `['about:blank']` therefore made every link in a message skip
 * the app's own checks - the scheme allowlist, the tap check, the phishing
 * mark and the composer hand-off for mailto: - and go to the OS as it was.
 *
 * Every WebView passes `WEBVIEW_ORIGIN_WHITELIST` so each navigation reaches
 * its handler, and the handler decides: load the initial document, refuse,
 * or open the URL through the app.
 */

import { isUserLinkNavigation } from './email-html';

/** Lets every navigation through to `onShouldStartLoadWithRequest`. */
export const WEBVIEW_ORIGIN_WHITELIST: string[] = ['*'];

export interface WebViewNavigationRequest {
  url?: string;
  navigationType?: string;
  isTopFrame?: boolean;
}

export type WebViewNavigationDecision =
  /** The WebView may load the URL (its own document). */
  | { kind: 'load' }
  /** Refused, nothing opens. */
  | { kind: 'block' }
  /** A mailto: link: open the app's composer with it. */
  | { kind: 'compose'; url: string }
  /** Hand the URL to the OS. */
  | { kind: 'open'; url: string };

const BLOCK: WebViewNavigationDecision = { kind: 'block' };

// No whitespace or control characters anywhere: what the OS gets is exactly
// what was checked.
// eslint-disable-next-line no-control-regex
const CLEAN = /^[^\u0000-\u0020\u007f]+$/;

/**
 * The message body WebView. Only its initial about:blank document loads
 * (`source={{ html }}` loads as about:blank on both platforms). A `data:` or
 * any other navigation would replace the body with no way back, so it is
 * refused. A link opens only when the user taps one in the top document
 * (iOS says how a navigation started; Android always reports 'other'), never
 * while the message is marked as phishing, and only for http(s), tel and
 * sms; mailto: goes to the composer.
 */
export function messageBodyNavigation(
  request: WebViewNavigationRequest,
  platform: string,
  opts: { phishingMarked: boolean },
): WebViewNavigationDecision {
  const url = request.url ?? '';
  if (!url || url === 'about:blank') return { kind: 'load' };
  if (!isUserLinkNavigation(request, platform)) return BLOCK;
  if (opts.phishingMarked) return BLOCK;
  if (!CLEAN.test(url)) return BLOCK;
  if (/^mailto:/i.test(url)) return { kind: 'compose', url };
  if (/^(https?|tel|sms):/i.test(url)) return { kind: 'open', url };
  return BLOCK;
}

/**
 * The attachment viewers, which load one local file. That file loads; a
 * tapped http(s) link in it (a PDF's, say) opens in the browser; everything
 * else is refused.
 */
export function attachmentViewerNavigation(
  request: WebViewNavigationRequest,
  fileUri: string,
  platform: string,
): WebViewNavigationDecision {
  const url = request.url ?? '';
  if (url && url === fileUri) return { kind: 'load' };
  if (!url || !isUserLinkNavigation(request, platform)) return BLOCK;
  if (CLEAN.test(url) && /^https?:\/\//i.test(url)) return { kind: 'open', url };
  return BLOCK;
}
