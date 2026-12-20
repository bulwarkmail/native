import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(join(__dirname, '../..', rel), 'utf8');

describe('AttachmentPreviewModal toast host (#207)', () => {
  it('renders ToastHost inside the full-screen modal so save confirmations stay visible', () => {
    const src = read('components/email/AttachmentPreviewModal.tsx');
    expect(src).toMatch(/import \{ ToastHost \} from '\.\.\/ToastHost';/);
    expect(src).toMatch(/<SafeAreaModal[\s\S]*\{content\}\s*<ToastHost \/>\s*<\/SafeAreaModal>/);
  });
});
