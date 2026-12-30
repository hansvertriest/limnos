// Draws the app icon (the top-bar `Logo` in ui/glyph.tsx: a light twin-peaked volcano outline with an
// ember rising from its notch crater, on basalt) and writes it to static/icons/: the SVG favicon and the
// PNG fallbacks the manifest and iOS use. The ember is a bold filled flame rather than the Logo's thin
// flicks, so it stays visible at 16px. The PNGs are committed; rerun this after changing the drawing:
// `node scripts/build-icons.mjs`. Playwright (a root dev dependency) rasterizes the SVG.
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const out = fileURLToPath(new URL('../static/icons/', import.meta.url));

/** The theme's basalt colours (styles.css): background, ink, ember and lava. */
const BG = '#0f0e0d';
const INK = '#e9e4dd';
const EM = '#ff6a2a';
const LAVA = '#ffb347';

/**
 * The icon on a 64×64 grid. `inset` shrinks the drawing towards the centre, so a maskable icon keeps
 * it inside the safe circle (80% of the size); `round` rounds the tile's corners. `small` is the bold
 * variant for 16–32px: a thicker outline, and no lava core or spark, which would only blur there.
 */
function icon({ inset = 0, round = 14, small = false } = {}) {
  const scale = (64 - 2 * inset) / 64;
  const stroke = small ? 4.6 : 3.4;
  const detail = small
    ? ''
    : `
    <path d="M32 27.5 C28.6 27.5 27.4 23.6 29.4 20.6 C30.6 18.8 30.9 16.8 30.6 14.6 C34 17.2 35.8 20.6 35.2 23.6 C34.8 26 33.6 27.5 32 27.5 Z" fill="${LAVA}"/>
    <circle cx="42.5" cy="9.5" r="2.4" fill="${EM}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="${round}" fill="${BG}"/>
  <g transform="translate(${inset} ${inset}) scale(${scale})">
    <path d="M5 55 L22.5 24 L32 36 L41.5 24 L59 55 Z" fill="none" stroke="${INK}" stroke-width="${stroke}" stroke-linejoin="round"/>
    <path d="M32 31 C25 31 22.6 24 26 18 C28.2 14.2 28.6 10.4 27.4 4.5 C35.4 9 40.6 15.6 39.6 22.6 C39 27.6 36 31 32 31 Z" fill="${EM}"/>${detail}
  </g>
</svg>
`;
}

/** Every PNG: its file, its size in pixels and its drawing. */
const PNGS = [
  { file: 'icon-32.png', size: 32, svg: icon({ small: true }) },
  { file: 'apple-touch-icon.png', size: 180, svg: icon({ round: 0 }) },
  { file: 'icon-192.png', size: 192, svg: icon() },
  { file: 'icon-512.png', size: 512, svg: icon() },
  { file: 'icon-maskable-512.png', size: 512, svg: icon({ inset: 10, round: 0 }) },
];

await mkdir(out, { recursive: true });
await writeFile(`${out}favicon.svg`, icon({ small: true }));
const browser = await chromium.launch();
try {
  for (const png of PNGS) {
    const page = await browser.newPage({ viewport: { width: png.size, height: png.size } });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${png.size}px;height:${png.size}px}</style>${png.svg}`);
    await page.screenshot({ path: `${out}${png.file}`, omitBackground: true });
    await page.close();
    console.log(`wrote static/icons/${png.file}`);
  }
} finally {
  await browser.close();
}
