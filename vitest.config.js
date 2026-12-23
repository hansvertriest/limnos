// Vitest runs every package's `*.test.ts` from the root. Tests read the engine's source, like
// typecheck and lint do (see packages/cli/tsconfig.json).
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@limnos/engine': fileURLToPath(new URL('./packages/engine/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['packages/*/src/**/*.test.ts'],
  },
});
