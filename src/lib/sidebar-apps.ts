import React from 'react';
import { useSettingsStore, type SidebarApp } from '../stores/settings-store';
import { usePolicyFeature } from '../stores/policy-store';
import { t } from '../stores/locale-store';
import { toast } from '../stores/toast-store';
import { webAddressInput } from './compose-link';
import { openExternalUrl } from './open-url';

/**
 * The apps the drawer lists: those with "Show on mobile", in the user's
 * order. Only web addresses, with https:// added where an earlier version
 * saved one without it.
 */
export function mobileSidebarApps(apps: readonly SidebarApp[]): SidebarApp[] {
  return apps.flatMap((app) => {
    const url = app.showOnMobile ? webAddressInput(app.url) : null;
    return url ? [{ ...app, url }] : [];
  });
}

/**
 * The apps for the drawer; none while the organisation switches sidebar apps
 * off, as in the webmail (hooks/use-resolved-sidebar-apps.ts).
 */
export function useMobileSidebarApps(): SidebarApp[] {
  // Deriving the list in the selector would make a new array per call, which
  // zustand v5 reads as a changed snapshot on every render (infinite loop).
  const apps = useSettingsStore((s) => s.sidebarApps);
  const enabled = usePolicyFeature('sidebarAppsEnabled');
  return React.useMemo(() => (enabled ? mobileSidebarApps(apps) : []), [apps, enabled]);
}

/**
 * Open a sidebar app. Inline (iframe) apps have no native equivalent, so
 * both open modes hand the address to the system browser.
 */
export async function openSidebarApp(app: Pick<SidebarApp, 'url'>): Promise<void> {
  const url = webAddressInput(app.url);
  if (!url || !(await openExternalUrl(url))) {
    toast.error(t('contacts.detail.open_link_failed', 'Cannot open link'));
  }
}
