import React from 'react';
import { StyleSheet, View } from 'react-native';
import SidebarDrawer from './SidebarDrawer';
import { useEmailStore } from '../stores/email-store';
import {
  closeDrawer, removeScreenDrawer, setScreenDrawer, useDrawerStore,
  type DrawerName, type ScreenDrawerName,
} from '../stores/drawer-store';

const IDLE_TIMEOUT_MS = 2000;

/** True once the drawer should be built: when the app is idle, or on an earlier tap. */
function useDrawerBuilt(name: DrawerName, ready: boolean): boolean {
  const open = useDrawerStore((s) => s.open === name);
  const [built, setBuilt] = React.useState(false);

  React.useEffect(() => {
    if (!ready || built) return undefined;
    const handle = requestIdleCallback(() => setBuilt(true), { timeout: IDLE_TIMEOUT_MS });
    return () => cancelIdleCallback(handle);
  }, [ready, built]);

  if (open && !built) setBuilt(true);
  return built;
}

function MailDrawer() {
  const available = useDrawerStore((s) => s.mailAvailable);
  const hasMailboxes = useEmailStore((s) => s.mailboxes.length > 0);
  const built = useDrawerBuilt('mail', available && hasMailboxes);
  return available && built ? <SidebarDrawer onClose={closeDrawer} /> : null;
}

function ScreenDrawerSlot({ name }: { name: ScreenDrawerName }) {
  const drawer = useDrawerStore((s) => s.screenDrawers[name]);
  const built = useDrawerBuilt(name, !!drawer);
  return drawer && built ? drawer : null;
}

/** Every tab's side drawer, over the screens and the tab bar. */
export function Drawers() {
  return (
    <>
      <MailDrawer />
      <ScreenDrawerSlot name="calendar" />
      <ScreenDrawerSlot name="contacts" />
    </>
  );
}

/** Draws a screen's drawer in `Drawers`: inside the screen it would end above the tab bar. */
export function ScreenDrawer({ name, children }: { name: ScreenDrawerName; children: React.ReactElement }) {
  React.useLayoutEffect(() => setScreenDrawer(name, children), [name, children]);
  // Not in the layout effect, whose cleanup also runs when the tab is frozen.
  React.useEffect(() => () => removeScreenDrawer(name), [name]);
  return null;
}

/** What the drawers cover: out of a screen reader's reach while one is open. */
export function DrawerBackground({ children }: { children: React.ReactNode }) {
  const open = useDrawerStore((s) => s.open !== null);
  return (
    <View
      collapsable={false}
      style={styles.fill}
      importantForAccessibility={open ? 'no-hide-descendants' : 'auto'}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
