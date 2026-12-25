// Bundles the browser app (src/browser/main.tsx, Preact + signals) into static/assets/.
// `--watch` rebuilds on change; `limnos ui` serves static/ as it is, so reload the page.
import { build, context } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const options = {
  absWorkingDir: root,
  entryPoints: ['src/browser/main.tsx'],
  outdir: 'static/assets',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  tsconfig: 'src/browser/tsconfig.json',
  minify: !watch,
  sourcemap: true,
  logLevel: 'info',
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
} else {
  await build(options);
}
