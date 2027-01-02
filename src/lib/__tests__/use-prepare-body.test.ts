import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', async () => ({
  ...(await import('../../components/email/structured-mail/__tests__/render-native')).reactNativeMock(),
  PixelRatio: { getFontScale: () => 1.3 },
}));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('react-native-webview', () => ({ WebView: 'WebView' }));
vi.mock('../../components/icons', () => ({ Image: 'Icon', FishHook: 'Icon', UserCheck: 'Icon' }));
vi.mock('../../components/email/LinkActionSheet', () => ({ LinkActionSheet: () => null }));
vi.mock('../email-export', () => ({ fetchInlineImageDataUri: vi.fn() }));
vi.mock('../print-message', () => ({ registerPrintableBody: vi.fn() }));
vi.mock('../email-body-document', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../email-body-document')>();
  return { ...actual, bodyDocument: vi.fn(actual.bodyDocument) };
});

import type { Email } from '../../api/types';
import EmailBodyView from '../../components/EmailBodyView';
import { render, renderHook, unmountAllHooks } from '../../components/email/structured-mail/__tests__/render-native';
import { useSettingsStore } from '../../stores/settings-store';
import { bodyDocument, clearBodyDocuments } from '../email-body-document';
import { usePrepareBody } from '../use-prepare-body';

const documents = vi.mocked(bodyDocument);
const defaults = useSettingsStore.getState();

function message(type: string, value: string): Email {
  const part = { partId: '1', type };
  return {
    id: 'e1', from: [{ email: 'a@example.org' }], keywords: {}, preview: 'Preview', htmlBody: [part], textBody: [part],
    bodyValues: { 1: { value } },
  } as unknown as Email;
}

const HTML = message('text/html', '<p>Hi</p><img src="https://example.org/a.png">');
const TEXT = message('text/plain', 'Hi\n> quoted');

beforeEach(() => {
  clearBodyDocuments();
  documents.mockClear();
  useSettingsStore.setState(defaults, true);
});
afterEach(() => unmountAllHooks());

describe('usePrepareBody', () => {
  it.each([
    ['HTML', HTML, {}],
    ['plain text', TEXT, {}],
    ['dark HTML', HTML, { theme: 'dark' }],
    ['dark plain text', TEXT, { theme: 'dark', messageZoom: 125 }],
    ['HTML read as plain text', HTML, { plainTextMode: true }],
    ['HTML with remote content allowed', HTML, { externalContentPolicy: 'allow' }],
    ['HTML from a trusted sender', HTML, { trustedSenders: ['a@example.org'] }],
  ])('builds the document the reader shows: %s', (_name, email, settings) => {
    useSettingsStore.setState(settings as never);
    renderHook(() => usePrepareBody()).current(email, 'shared');
    render(React.createElement(EmailBodyView, { email, senderEmail: 'a@example.org', jmapAccountId: 'shared' }));
    const [prepared, shown] = documents.mock.results;
    expect(shown.value).toBe(prepared.value);
  });
});
