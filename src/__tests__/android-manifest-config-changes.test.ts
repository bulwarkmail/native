import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('Android MainActivity configChanges (#230)', () => {
  it('handles fontScale without density so density changes resize the Fabric viewport cleanly', () => {
    const manifest = fs.readFileSync(
      path.resolve(__dirname, '..', '..', 'android/app/src/main/AndroidManifest.xml'),
      'utf8',
    );
    const activity = manifest.match(/<activity[^>]*android:name="\.MainActivity"[^>]*>/);
    expect(activity).not.toBeNull();
    const configChanges = activity![0].match(/android:configChanges="([^"]+)"/);
    expect(configChanges).not.toBeNull();
    const values = configChanges![1].split('|');
    expect(values).toContain('fontScale');
    expect(values).not.toContain('density');
  });

  it('re-measures bottom tab labels on live fontScale changes and keeps horizontal labels snug', () => {
    const app = fs.readFileSync(path.resolve(__dirname, '..', '..', 'App.tsx'), 'utf8');
    expect(app).toMatch(/const \{ fontScale \} = useWindowDimensions\(\);/);
    expect(app).toMatch(/const tabLabelKey = Math\.round\(fontScale \* 100\);/);
    expect(app).toMatch(/fontScale > 1\.15 \? \{ height: 54 \+ bottomInset \} : null/);
    expect(app).toMatch(/tabBarLabel: \(\{ color, children, position \}\) => \([\s\S]*?key=\{tabLabelKey\}[\s\S]*?position === 'beside-icon'[\s\S]*?width: '100%'/);
  });
});
