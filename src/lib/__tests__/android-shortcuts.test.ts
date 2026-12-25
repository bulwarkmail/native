import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// A shortcut's intent names the package it opens, which each flavor has its
// own of (productFlavors in build.gradle). A flavor without a shortcuts.xml of
// its own gets the one in src/main.
const app = path.resolve(__dirname, '../../../android/app');
const shortcutsOf = (sourceSet: string) => path.join(app, 'src', sourceSet, 'res/xml/shortcuts.xml');
const gradle = fs.readFileSync(path.join(app, 'build.gradle'), 'utf8');
const flavors = [...gradle.matchAll(/^ {8}(\w+) \{\s+dimension "distribution"\s+applicationId '([^']+)'/gm)]
  .map(([, name, applicationId]) => ({ name, applicationId }));
const shortcuts = (file: string) => [...fs.readFileSync(file, 'utf8').matchAll(
  /android:shortcutId="([^"]+)"[\s\S]*?android:targetPackage="([^"]+)"[\s\S]*?android:data="([^"]+)"/g,
)].map(([, id, targetPackage, data]) => ({ id, targetPackage, data }));

describe('Android app shortcuts', () => {
  it('finds both flavors', () => {
    expect(flavors.map((f) => f.name)).toEqual(['github', 'play']);
  });

  it.each(flavors)('open the $name build itself', ({ name, applicationId }) => {
    const own = shortcutsOf(name);
    const list = shortcuts(fs.existsSync(own) ? own : shortcutsOf('main'));
    expect(list.map((s) => s.targetPackage)).toEqual(list.map(() => applicationId));
    // The same shortcuts in every build.
    expect(list.map(({ id, data }) => ({ id, data }))).toEqual(
      shortcuts(shortcutsOf('main')).map(({ id, data }) => ({ id, data })),
    );
    expect(list.length).toBe(4);
  });
});
