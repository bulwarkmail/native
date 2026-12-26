import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(__dirname, '../../..');
const PLUGIN = path.join(ROOT, 'plugins/ios-webview-warmup');

describe('a message opened right after iOS starts the app', () => {
  it('has the web view starting while the app itself still loads', () => {
    const config = fs.readFileSync(path.join(ROOT, 'app.config.js'), 'utf8');
    expect(config).toContain("'./plugins/ios-webview-warmup'");
    const { FILES } = createRequire(__filename)(path.join(PLUGIN, 'index.js')) as { FILES: string[] };
    for (const file of FILES) expect(fs.existsSync(path.join(PLUGIN, file))).toBe(true);
    const source = fs.readFileSync(path.join(PLUGIN, 'BulwarkWebViewWarmUp.m'), 'utf8');
    expect(source).toContain('UISceneWillConnectNotification');
    expect(source).not.toContain('UIApplicationDidFinishLaunchingNotification');
  });

  it('keeps nothing on disk and gives the memory back', () => {
    const source = fs.readFileSync(path.join(PLUGIN, 'BulwarkWebViewWarmUp.m'), 'utf8');
    expect(source).toContain('nonPersistentDataStore');
    expect(source).toContain('UIApplicationDidReceiveMemoryWarningNotification');
  });
});
