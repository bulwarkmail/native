import type React from 'react';
import { create } from 'zustand';

export type ScreenDrawerName = 'calendar' | 'contacts';
export type DrawerName = 'mail' | ScreenDrawerName;

interface DrawerState {
  open: DrawerName | null;
  /** False while the folder list is docked, or before the Mail tab knows its layout. */
  mailAvailable: boolean;
  /** The account switcher at the top of the folder list, docked or not. */
  accountMenu: boolean;
  /** Drawers defined by a tab's screen and drawn over the tab bar. */
  screenDrawers: Partial<Record<ScreenDrawerName, React.ReactElement>>;
}

export const useDrawerStore = create<DrawerState>(() => ({
  open: null,
  mailAvailable: false,
  accountMenu: false,
  screenDrawers: {},
}));

export function openMailDrawer(accountMenu: boolean): void {
  useDrawerStore.setState({ open: 'mail', accountMenu });
}

export function openDrawer(name: ScreenDrawerName): void {
  useDrawerStore.setState({ open: name });
}

export function closeDrawer(): void {
  if (useDrawerStore.getState().open) useDrawerStore.setState({ open: null });
}

export function setAccountMenuOpen(accountMenu: boolean): void {
  if (useDrawerStore.getState().accountMenu !== accountMenu) useDrawerStore.setState({ accountMenu });
}

export function setMailDrawerAvailable(mailAvailable: boolean): void {
  useDrawerStore.setState(({ open }) => ({
    mailAvailable,
    open: !mailAvailable && open === 'mail' ? null : open,
  }));
}

export function setScreenDrawer(name: ScreenDrawerName, drawer: React.ReactElement): void {
  useDrawerStore.setState(({ screenDrawers }) => ({ screenDrawers: { ...screenDrawers, [name]: drawer } }));
}

export function removeScreenDrawer(name: ScreenDrawerName): void {
  useDrawerStore.setState(({ open, screenDrawers }) => ({
    open: open === name ? null : open,
    screenDrawers: { ...screenDrawers, [name]: undefined },
  }));
}
