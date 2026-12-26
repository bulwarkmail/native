import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const view = fs.readFileSync(path.resolve(__dirname, '../EmailBodyView.tsx'), 'utf8');

describe('the first message opened after the app starts', () => {
  it('shows loading lines, never an empty page, until its text is drawn', () => {
    expect(view).toContain('React.useState(!firstBodyDrawn)');
    expect(view).toMatch(/\{waitingForFirstBody && <BodyPlaceholder/);
  });

  it('takes the lines away once the text has a height, and also when a page reports none', () => {
    expect(view.match(/^\s*firstBodyShown\(\);$/gm)).toHaveLength(2);
  });
});
