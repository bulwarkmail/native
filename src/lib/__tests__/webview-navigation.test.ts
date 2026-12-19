import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const linking = vi.hoisted(() => ({
  openURL: vi.fn(async () => undefined),
  canOpenURL: vi.fn(async () => true),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios', select: <T,>(spec: { ios?: T; default?: T }) => spec.ios ?? spec.default },
  Linking: linking,
  StyleSheet: { create: <T,>(s: T) => s },
  View: 'View',
  Text: 'Text',
  ActivityIndicator: 'ActivityIndicator',
}));

import {
  attachmentViewerNavigation,
  messageBodyNavigation,
  WEBVIEW_ORIGIN_WHITELIST,
} from '../webview-navigation';
import { isEditorNavigationAllowed } from '../editor-html';
// The library's own gate in front of onShouldStartLoadWithRequest.
import { createOnShouldStartLoadWithRequest } from 'react-native-webview/src/WebViewShared';

const tap = (url: string) => ({ url, navigationType: 'click', isTopFrame: true });

describe('messageBodyNavigation', () => {
  const opts = { phishingMarked: false };

  it('loads only the initial about:blank document', () => {
    expect(messageBodyNavigation({ url: 'about:blank', navigationType: 'other' }, 'ios', opts)).toEqual({ kind: 'load' });
    expect(messageBodyNavigation({ url: '' }, 'android', opts)).toEqual({ kind: 'load' });
    expect(messageBodyNavigation(tap('about:srcdoc'), 'ios', opts)).toEqual({ kind: 'block' });
    expect(messageBodyNavigation(tap('data:text/html,<p>x</p>'), 'ios', opts)).toEqual({ kind: 'block' });
  });

  it('opens a tapped web, tel or sms link and composes for mailto:', () => {
    expect(messageBodyNavigation(tap('https://example.org/a'), 'ios', opts)).toEqual({ kind: 'open', url: 'https://example.org/a' });
    expect(messageBodyNavigation(tap('http://example.org'), 'ios', opts)).toEqual({ kind: 'open', url: 'http://example.org' });
    expect(messageBodyNavigation(tap('tel:+4912345'), 'ios', opts)).toEqual({ kind: 'open', url: 'tel:+4912345' });
    expect(messageBodyNavigation(tap('sms:+4912345'), 'ios', opts)).toEqual({ kind: 'open', url: 'sms:+4912345' });
    expect(messageBodyNavigation(tap('mailto:a@example.org'), 'ios', opts)).toEqual({ kind: 'compose', url: 'mailto:a@example.org' });
  });

  it('refuses every other scheme, the app\'s own included', () => {
    for (const url of [
      'org.bulwarkmail.mobile://compose?subject=X',
      'bulwark://settings',
      'intent://x#Intent;end',
      'javascript:alert(1)',
      'file:///etc/hosts',
      'content://x/y',
      'ftp://example.org',
    ]) {
      expect(messageBodyNavigation(tap(url), 'ios', opts)).toEqual({ kind: 'block' });
      expect(messageBodyNavigation({ url }, 'android', opts)).toEqual({ kind: 'block' });
    }
  });

  it('refuses a navigation that is not a tap on iOS, or comes from a sub-frame', () => {
    expect(messageBodyNavigation({ url: 'https://example.org', navigationType: 'other', isTopFrame: true }, 'ios', opts)).toEqual({ kind: 'block' });
    expect(messageBodyNavigation({ url: 'https://example.org', navigationType: 'click', isTopFrame: false }, 'ios', opts)).toEqual({ kind: 'block' });
    expect(messageBodyNavigation({ url: 'https://example.org', isTopFrame: false }, 'android', opts)).toEqual({ kind: 'block' });
    // Android reports 'other' for a tap as well.
    expect(messageBodyNavigation({ url: 'https://example.org', navigationType: 'other' }, 'android', opts)).toEqual({ kind: 'open', url: 'https://example.org' });
  });

  it('opens nothing while the message is marked as phishing', () => {
    expect(messageBodyNavigation(tap('https://example.org'), 'ios', { phishingMarked: true })).toEqual({ kind: 'block' });
    expect(messageBodyNavigation(tap('mailto:a@example.org'), 'ios', { phishingMarked: true })).toEqual({ kind: 'block' });
  });

  it('refuses a URL with whitespace or control characters in it', () => {
    expect(messageBodyNavigation(tap('https://example.org/a b'), 'ios', opts)).toEqual({ kind: 'block' });
    expect(messageBodyNavigation(tap('https://example.org/\u0000'), 'ios', opts)).toEqual({ kind: 'block' });
  });
});

describe('attachmentViewerNavigation', () => {
  const file = 'file:///cache/preview/a.pdf';

  it('loads the viewed file only', () => {
    expect(attachmentViewerNavigation({ url: file }, file, 'ios')).toEqual({ kind: 'load' });
    expect(attachmentViewerNavigation({ url: 'file:///cache/preview/b.html' }, file, 'ios')).toEqual({ kind: 'block' });
    expect(attachmentViewerNavigation({ url: '' }, file, 'android')).toEqual({ kind: 'block' });
  });

  it('opens a tapped web link and refuses other schemes', () => {
    expect(attachmentViewerNavigation(tap('https://example.org'), file, 'ios')).toEqual({ kind: 'open', url: 'https://example.org' });
    expect(attachmentViewerNavigation({ url: 'https://example.org', navigationType: 'other' }, file, 'ios')).toEqual({ kind: 'block' });
    expect(attachmentViewerNavigation(tap('org.bulwarkmail.mobile://compose'), file, 'ios')).toEqual({ kind: 'block' });
    expect(attachmentViewerNavigation(tap('mailto:a@example.org'), file, 'ios')).toEqual({ kind: 'block' });
  });
});

describe('react-native-webview gate with WEBVIEW_ORIGIN_WHITELIST', () => {
  beforeEach(() => {
    linking.openURL.mockClear();
    linking.canOpenURL.mockClear();
  });

  // The library opens a URL that fails originWhitelist with Linking itself,
  // without asking onShouldStartLoadWithRequest.
  const run = (originWhitelist: readonly string[], url: string, handler: (e: { url: string }) => boolean) => {
    const loadRequest = vi.fn();
    const onShould = vi.fn(handler);
    createOnShouldStartLoadWithRequest(loadRequest, originWhitelist, onShould as never)({
      nativeEvent: { url, lockIdentifier: 1, navigationType: 'click', isTopFrame: true },
    } as never);
    return { loadRequest, onShould };
  };

  it('hands every URL to the handler and never to Linking directly', async () => {
    const handler = (e: { url: string }) => messageBodyNavigation({ ...e, navigationType: 'click', isTopFrame: true }, 'ios', { phishingMarked: false }).kind === 'load';
    for (const url of [
      'about:blank',
      'https://example.org',
      'mailto:a@example.org',
      'org.bulwarkmail.mobile://compose?subject=X',
      'intent://x#Intent;end',
      'weird',
    ]) {
      const { loadRequest, onShould } = run(WEBVIEW_ORIGIN_WHITELIST, url, handler);
      expect(onShould).toHaveBeenCalledTimes(1);
      expect(loadRequest).toHaveBeenCalledWith(url === 'about:blank', url, 1);
    }
    await Promise.resolve();
    expect(linking.canOpenURL).not.toHaveBeenCalled();
    expect(linking.openURL).not.toHaveBeenCalled();
  });

  it('(why) a narrow whitelist skips the handler and opens the URL itself', async () => {
    const { onShould } = run(['about:blank'], 'org.bulwarkmail.mobile://compose?subject=X', () => false);
    expect(onShould).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(linking.openURL).toHaveBeenCalledWith('org.bulwarkmail.mobile://compose?subject=X');
  });

  it('keeps the editors on their initial document', () => {
    for (const url of ['https://example.org', 'org.bulwarkmail.mobile://compose', 'data:text/html,x']) {
      const { loadRequest, onShould } = run(WEBVIEW_ORIGIN_WHITELIST, url, (e) => isEditorNavigationAllowed(e.url));
      expect(onShould).toHaveBeenCalled();
      expect(loadRequest).toHaveBeenCalledWith(false, url, 1);
    }
    expect(linking.openURL).not.toHaveBeenCalled();
  });
});

describe('every WebView routes navigations through its handler', () => {
  const files = [
    'components/EmailBodyView.tsx',
    'components/RichTextEditor.tsx',
    'components/settings/VacationSettings.tsx',
    'components/email/AttachmentPreviewModal.tsx',
  ];

  it('uses WEBVIEW_ORIGIN_WHITELIST and onShouldStartLoadWithRequest on each <WebView>', () => {
    const srcRoot = path.resolve(__dirname, '../..');
    for (const file of files) {
      const source = fs.readFileSync(path.join(srcRoot, file), 'utf8');
      const tags = source.split(/<WebView\s/).slice(1).map((rest) => rest.slice(0, rest.indexOf('/>')));
      expect(tags.length, file).toBeGreaterThan(0);
      for (const tag of tags) {
        expect(tag, file).toContain('originWhitelist={WEBVIEW_ORIGIN_WHITELIST}');
        expect(tag, file).toContain('onShouldStartLoadWithRequest=');
      }
    }
  });

  it('has no other WebView in the app', () => {
    const srcRoot = path.resolve(__dirname, '../..');
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(full);
        } else if (entry.name.endsWith('.tsx') && /<WebView\s/.test(fs.readFileSync(full, 'utf8'))) {
          found.push(path.relative(srcRoot, full).split(path.sep).join('/'));
        }
      }
    };
    walk(srcRoot);
    expect(found.sort()).toEqual([...files].sort());
  });
});
