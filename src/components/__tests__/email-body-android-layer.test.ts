import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

describe('Android WebView surface and pager width (#225)', () => {
  it('warms up Chromium once per process from MainActivity and BulwarkWebViewModule', () => {
    const mainActivity = fs.readFileSync(
      path.resolve(__dirname, '..', '..', '..', 'android/app/src/main/java/com/anonymous/bulwarkmobile/MainActivity.kt'),
      'utf8',
    );
    const mod = fs.readFileSync(
      path.resolve(__dirname, '..', '..', '..', 'android/app/src/main/java/com/anonymous/bulwarkmobile/BulwarkWebViewModule.kt'),
      'utf8',
    );
    expect(mainActivity).toMatch(/BulwarkWebViewModule\.scheduleWarmUp\(this\)/);
    expect(mod).toMatch(/fun isWarmedUp\(\): Boolean/);
    expect(mod).toMatch(/fun scheduleWarmUp\(activity: Activity\)/);
  });

  it('does not force androidLayerType hardware on email body WebViews and recovers on cold start or renderer exit', () => {
    const src = read('components/EmailBodyView.tsx');
    expect(src).not.toMatch(/androidLayerType\s*=\s*\{[^}]*hardware/);
    expect(src).toMatch(/onRenderProcessGone=\{handleRenderProcessGone\}/);
    expect(src).toMatch(/onContentProcessDidTerminate=\{handleRenderProcessGone\}/);
    expect(src).toMatch(/retriedRenderRef\.current === renderKey/);
    expect(src).toMatch(/key=\{prepared\.isHtml \? `\$\{webviewGen\}:\$\{textFactor\}` : webviewGen\}/);
    expect(src).toMatch(/let androidWebViewWarmed = false;/);
    expect(src).toMatch(/NativeModules\.BulwarkWebView\?\.isWarmedUp\?\.\(\)/);
    expect(src).toMatch(/overScrollMode="never"/);
    expect(src).toMatch(/Platform\.OS === 'android' && \{ opacity: 0\.99 \}/);
    expect(src).toMatch(/\.\.\.\(Platform\.OS === 'ios' \? \{ overflow: 'hidden' as const \} : null\)/);
  });

  it('keeps fractional dp pager widths and defers inactive neighbour WebViews on Android', () => {
    const src = read('screens/EmailThreadScreen.tsx');
    const match = src.match(/const onPagerLayout = React\.useCallback\([\s\S]*?\}, \[\]\);/);
    expect(match).not.toBeNull();
    expect(match![0]).not.toMatch(/Math\.round/);
    expect(match![0]).toMatch(/Math\.abs\(prev - width\) < 0\.01/);
    expect(src).toMatch(/deferBody=\{!full \|\| !bodyEnabled \|\| \(Platform\.OS === 'android' && !active\)\}/);
  });
});
