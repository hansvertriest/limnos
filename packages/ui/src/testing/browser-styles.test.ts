import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

// The browser's lint rules ban Node built-ins, so this check of its stylesheet lives here.
describe('browser styles.css', () => {
  it('wraps a step warning with a long unbroken token (a path or URL) instead of overflowing', async () => {
    const css = await readFile(new URL('../browser/styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/#lm \.swn li\{[^}]*overflow-wrap:anywhere/);
  });
});
