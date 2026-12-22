import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { getDictionary, translate } from '../../i18n';
import {
  type SettingsTabId,
  SETTINGS_SEARCH_PATHS,
  buildSettingsSearchIndex,
  normalizeSettingsQuery,
  subResultsForQuery,
  tabMatchesQuery,
} from '../../lib/settings-search';

// The iOS e2e flows (.maestro) and their runner (scripts/e2e/run-flows.sh).
// They only run on a macOS simulator in CI; this checks the parts that went
// wrong there.

const ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

describe('run-flows.sh: one more try when the Maestro driver failed', () => {
  const script = read('scripts/e2e/run-flows.sh');
  const pattern = /^DRIVER_DIED='([^']+)'$/m.exec(script)?.[1] ?? '';
  const driverDied = new RegExp(pattern);

  it('retries a flow whose driver died or never started', () => {
    expect(pattern).not.toBe('');
    // Maestro's own lines, from runs 41220976434 and earlier.
    for (const line of [
      'xcuitest.installer.LocalXCTestInstaller$IOSDriverTimeoutException: iOS driver not ready in time, consider increasing timeout by configuring MAESTRO_DRIVER_STARTUP_TIMEOUT env variable',
      'iOS driver not ready in time, consider increasing timeout',
      'maestro.DeviceUnreachableException: Device became unreachable',
      'Transport unreachable',
    ]) expect(line).toMatch(driverDied);
  });

  it('does not retry a flow that failed on the app', () => {
    for (const line of [
      'Assertion is false: "The account is removed from this device.*" is visible',
      'Element not found: Text matching regex: Sign out',
    ]) expect(line).not.toMatch(driverDied);
  });

  it('greps the flow\'s debug output for it, and tries at most twice', () => {
    expect(script).toContain('grep -rqE "$DRIVER_DIED" "$DEBUG_DIR/$name$suffix" 2>/dev/null || break');
    expect(script).toMatch(/for attempt in 1 2; do\n\s+suffix=""/);
    expect(script).toContain('[ $attempt -eq 2 ] && break');
  });
});

describe('15-email-discovery types through type.yaml', () => {
  const flow = read('.maestro/signin/15-email-discovery.yaml');

  it('types the address with the checked subflow, not a bare inputText', () => {
    expect(flow).not.toMatch(/^- inputText:/m);
    expect(flow).toMatch(/- runFlow:\n {4}file: \.\.\/subflows\/type\.yaml\n {4}env:\n {6}FIELD: login-email-input\n {6}TAP: "no"\n {6}TEXT: \$\{ACCOUNT\}@example\.org\n/);
  });

  it('names a field the email step has', () => {
    expect(read('src/screens/login/EmailStep.tsx')).toContain('testID="login-email-input"');
  });
});

describe('sign-out.yaml survives a keyboard over "Sign out"', () => {
  const flow = read('.maestro/subflows/sign-out.yaml');
  const retry = /- retry:\n {4}maxRetries: 1\n {4}commands:\n([\s\S]*?)(?=\n# |\n- |$)/.exec(flow)?.[1] ?? '';

  it('taps "Sign out" and waits for the dialog inside one retry', () => {
    expect(retry).toMatch(/- tapOn: "Sign out"\n {6}- extendedWaitUntil:\n {10}visible: "The account is removed from this device\.\*"/);
  });

  it('closes the keyboard and empties the settings search before the tap', () => {
    const tap = retry.indexOf('- tapOn: "Sign out"');
    const before = retry.slice(0, tap);
    expect(before).toMatch(/when:\n\s+visible: "Clear search"\n\s+commands:\n\s+- tapOn: "Clear search"/);
    // The keyboard is checked before and after the scroll.
    const hides = [...before.matchAll(/visible:\n\s+id: delete\n\s+commands:\n\s+- hideKeyboard/g)];
    expect(hides).toHaveLength(2);
    expect(before.lastIndexOf('hideKeyboard')).toBeGreaterThan(before.indexOf('scrollUntilVisible'));
  });
});

describe('stalwart-login-page.yaml on Stalwart 0.16, 1.1.0 and 1.3', () => {
  const flow = read('.maestro/subflows/stalwart-login-page.yaml');
  // The visible texts of each login page in document order (from /login of
  // stw-v016 and stw-rel). 1.1.0 adds the passkey button under "Sign in".
  const pages = {
    '0.16': ['Sign in', 'Enter your credentials to continue', 'Username', 'you@example.com', 'Password', '••••••••', 'Sign in'],
    '1.1.0': ['Sign in', 'Enter your credentials to continue', 'Username', 'you@example.com', 'Password', '••••••••', 'Sign in', 'Sign in with a passkey'],
    // The password field lost its placeholder.
    '1.3': ['Sign in', 'Enter your credentials to continue', 'Username', 'you@example.com', 'Password', 'Sign in', 'Sign in with a passkey'],
  };
  // Maestro matches a text selector against the whole text.
  const matches = (selector: string, text: string) => new RegExp(`^(?:${selector})$`).test(text);

  it('taps the one "Sign in" under the Password label on both', () => {
    const tap = /- tapOn:\n {4}text: "([^"]+)"\n {4}below: "([^"]+)"\n/.exec(flow);
    expect(tap).not.toBeNull();
    const [, text, anchor] = tap!;
    for (const texts of Object.values(pages)) {
      const at = texts.findIndex((t) => matches(anchor, t));
      expect(at).toBeGreaterThan(0);
      expect(texts.slice(at + 1).filter((t) => matches(text, t))).toEqual(['Sign in']);
    }
    expect(flow).not.toMatch(/index: 1/);
  });

  it('finds the username and password fields by texts the passkey button doesn\'t have', () => {
    for (const texts of Object.values(pages)) {
      expect(texts.filter((t) => matches('you@example.com', t))).toHaveLength(1);
      expect(texts.filter((t) => matches('Password', t))).toHaveLength(1);
    }
    expect(flow).toContain('HINT: "you@example.com"');
    expect(flow).toContain('- tapOn: "Password"');
  });
});

describe('boot-sim.sh skips iPhone Duo and empty runtimes on xcode-27', () => {
  const script = read('scripts/e2e/boot-sim.sh');

  it('excludes Duo devices and requires at least one matching device on the chosen runtime', () => {
    expect(script).toContain('contains("Duo") | not');
    expect(script).toContain('select(($matches | length) > 0)');
    expect(script).toContain('sort_by(.version)');
  });
});

describe('tablet landscape calendar and tags Maestro flows', () => {
  it('returns to the month grid if a notification prompt tap opened a day', () => {
    const flow = read('.maestro/features/09-calendar.yaml');
    const backIdx = flow.indexOf('visible: "Back to month"');
    const tapBackIdx = flow.indexOf('- tapOn: "Back to month"');
    const shotIdx = flow.indexOf('- takeScreenshot: calendar-01-month');
    const menuIdx = flow.indexOf('- tapOn: "Open menu"');
    expect(backIdx).toBeGreaterThan(-1);
    expect(tapBackIdx).toBeGreaterThan(backIdx);
    expect(tapBackIdx).toBeLessThan(shotIdx);
    expect(shotIdx).toBeLessThan(menuIdx);
  });

  it('searches Tags by a query unique to keywords without matching Email Tags as a sub-result', () => {
    const flow = read('.maestro/features/13-settings-more.yaml');
    expect(flow).toContain('TAB_ID: keywords, ROW: "Tags", Q: "Find tags", PROOF: "Email Tags"');
    expect(flow).not.toContain('TAB_ID: keywords, ROW: "Tags", Q: "Tag"');

    const en = getDictionary('en');
    const tEn = (key: string) => translate('en', key);
    const index = buildSettingsSearchIndex(en, tEn);
    const query = normalizeSettingsQuery('Find tags');
    const tabs = Object.keys(SETTINGS_SEARCH_PATHS) as SettingsTabId[];
    const matches = tabs.filter((tab) => tabMatchesQuery(index, tab, tab === 'keywords' ? 'Tags' : tab, query));
    expect(matches).toEqual(['keywords']);
    expect(subResultsForQuery(index, 'keywords', query).map((r) => r.label)).not.toContain('Email Tags');
    expect(subResultsForQuery(index, 'keywords', query).map((r) => r.label)).not.toContain('Email tags');
  });
});
