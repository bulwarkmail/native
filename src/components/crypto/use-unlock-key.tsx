import React from 'react';
import type { CryptoKeyRecord } from '../../stores/crypto-keys-store';
import { UnlockKeyDialog } from './UnlockKeyDialog';

/** The user closed the passphrase dialog. */
export class UnlockCancelledError extends Error {
  constructor() {
    super('The key was not unlocked');
    this.name = 'UnlockCancelledError';
  }
}

/** Ask for a key's passphrase from code: `ask` resolves true once it is unlocked. Render `dialog`. */
export function useUnlockKey(): { ask: (record: CryptoKeyRecord, reason?: string) => Promise<boolean>; dialog: React.ReactElement } {
  const [asked, setAsked] = React.useState<{ record: CryptoKeyRecord; reason?: string } | null>(null);
  const resolveRef = React.useRef<((ok: boolean) => void) | null>(null);
  const finish = (ok: boolean) => {
    setAsked(null);
    resolveRef.current?.(ok);
    resolveRef.current = null;
  };
  const ask = React.useCallback((record: CryptoKeyRecord, reason?: string) => new Promise<boolean>((resolve) => {
    resolveRef.current?.(false);
    resolveRef.current = resolve;
    setAsked({ record, reason });
  }), []);
  return {
    ask,
    dialog: (
      <UnlockKeyDialog
        record={asked?.record ?? null}
        reason={asked?.reason}
        onUnlocked={() => finish(true)}
        onCancel={() => finish(false)}
      />
    ),
  };
}
