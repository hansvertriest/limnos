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
    // The integration tests drive real git worktrees and shell processes; with every file running
    // in parallel a single one can take several seconds, so vitest's 5 s default made them flaky.
    // A real hang still fails, just later.
    testTimeout: 20_000,
  },
});
