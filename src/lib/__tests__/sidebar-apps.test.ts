import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Linking } from 'react-native';

vi.mock('../../stores/settings-store', () => ({ useSettingsStore: vi.fn() }));
vi.mock('../../stores/policy-store', () => ({ usePolicyFeature: vi.fn() }));

import type { SidebarApp } from '../../stores/settings-store';
import { useToastStore } from '../../stores/toast-store';
import { mobileSidebarApps, openSidebarApp } from '../sidebar-apps';

const app = (id: string, over: Partial<SidebarApp> = {}): SidebarApp => ({
  id, name: id, url: `https://${id}.example.com`, icon: 'Globe', openMode: 'tab', showOnMobile: true, ...over,
});

describe('sidebar apps in the drawer', () => {
  const openURL = vi.spyOn(Linking, 'openURL');

  beforeEach(() => {
    openURL.mockReset().mockResolvedValue(true as never);
    useToastStore.setState({ toasts: [] });
  });

  it('lists the ones shown on mobile, in the order they are kept', () => {
    const apps = [app('wiki'), app('chat', { showOnMobile: false }), app('board', { openMode: 'inline' }), app('a')];
    expect(mobileSidebarApps(apps).map((a) => a.id)).toEqual(['wiki', 'board', 'a']);
  });

  it('completes an address without a scheme and leaves out what is no web address', () => {
    const apps = [
      app('bare', { url: 'example.com' }), app('http', { url: 'http://intranet:8080/x' }),
      app('mail', { url: 'mailto:a@example.com' }), app('file', { url: 'file:///etc/hosts' }), app('empty', { url: '' }),
    ];
    expect(mobileSidebarApps(apps).map((a) => a.url)).toEqual(['https://example.com', 'http://intranet:8080/x']);
  });

  it('opens web addresses only, and says when one did not open', async () => {
    await openSidebarApp(app('wiki'));
    expect(openURL).toHaveBeenCalledWith('https://wiki.example.com');
    expect(useToastStore.getState().toasts).toEqual([]);

    openURL.mockClear();
    await openSidebarApp(app('other', { url: 'intent://x#Intent;end' }));
    expect(openURL).not.toHaveBeenCalled();
    openURL.mockRejectedValue(new Error('no browser'));
    await openSidebarApp(app('wiki'));
    expect(useToastStore.getState().toasts).toHaveLength(2);
  });
});
