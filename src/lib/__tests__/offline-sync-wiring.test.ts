import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// When the App starts the offline sync. No React Native renderer in the test
// env, so this checks the wiring; the sync itself is tested in
// offline-sync.test.ts.

const app = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'App.tsx'), 'utf8');

/** The dependencies of the effect that starts the sync. */
function syncEffectDeps(): string[] {
  const start = app.indexOf('void runOfflineSync(');
  expect(start).toBeGreaterThan(0);
  const close = app.indexOf('}, [', start);
  return app.slice(close + 4, app.indexOf(']', close)).split(',').map((d) => d.trim());
}

describe('offline sync in the App', () => {
  it('runs again for the account switched to', () => {
    const deps = syncEffectDeps();
    // A switch keeps a session up throughout, so a dependency on there being
    // one never changes; the effect has to follow the account.
    const accountDep = deps.find((d) => new RegExp(`const ${d} = useAuthStore\\(\\(s\\) => [^;]*activeAccountId`).test(app));
    expect(accountDep).toBeDefined();
  });
});
