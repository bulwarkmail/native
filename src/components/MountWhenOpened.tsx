import React from 'react';

/** Mounts its children the first time `open` is true and keeps them, so closing still animates. */
export function MountWhenOpened({ open, children }: { open: boolean; children: React.ReactNode }) {
  const [opened, setOpened] = React.useState(open);
  if (open && !opened) setOpened(true);
  return open || opened ? <>{children}</> : null;
}
