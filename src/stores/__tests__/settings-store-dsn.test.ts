import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DEFAULT_PERSISTED, mergeWithDefaults, SYNCED_SETTING_KEYS, toExportShape, useSettingsStore,
} from '../settings-store';

describe('requestDsnDefault setting', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    useSettingsStore.getState().resetToDefaults();
  });

  it('defaults to false, syncs under the webmail name, and initializes compose DSN state', () => {
    expect(DEFAULT_PERSISTED.requestDsnDefault).toBe(false);
    expect(useSettingsStore.getState().requestDsnDefault).toBe(false);
    expect(mergeWithDefaults({ requestDsnDefault: true }).requestDsnDefault).toBe(true);
    expect(SYNCED_SETTING_KEYS).toContain('requestDsnDefault');
    expect(toExportShape(DEFAULT_PERSISTED)).toHaveProperty('requestDsnDefault', false);

    const compose = fs.readFileSync(path.resolve(__dirname, '../../screens/ComposeScreen.tsx'), 'utf8');
    expect(compose).toMatch(/const requestDsnDefault = useSettingsStore\(\(s\) => s\.requestDsnDefault\);/);
    expect(compose).toMatch(/const \[requestDsn, setRequestDsn\] = React\.useState\(requestDsnDefault\);/);
  });
});
