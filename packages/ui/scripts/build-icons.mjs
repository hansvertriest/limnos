// Draws the app icon (a basalt volcano with an ember crater, after the `Logo` in ui/glyph.tsx) and
// writes it to static/icons/: the SVG favicon and the PNG fallbacks the manifest and iOS use.
// The PNGs are committed; rerun this after changing the drawing: `node scripts/build-icons.mjs`.
// Playwright (a root dev dependency) rasterizes the SVG, so no image library is needed.
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const out = fileURLToPath(new URL('../static/icons/', import.meta.url));

/**
 * The icon on a 64×64 grid. `inset` shrinks the drawing towards the centre, so a maskable icon keeps
 * it inside the safe circle (80% of the size); `round` rounds the tile's corners.
 */
function icon({ inset = 0, round = 14 } = {}) {
  const scale = (64 - 2 * inset) / 64;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <radialGradient id="glow" cx="32" cy="22" r="20" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#ffb347" stop-opacity=".9"/>
      <stop offset=".45" stop-color="#ff6a2a" stop-opacity=".35"/>
      <stop offset="1" stop-color="#ff6a2a" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="rock" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#4f4943"/>
      <stop offset="1" stop-color="#1c1a18"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="${round}" fill="#0f0e0d"/>
  <g transform="translate(${inset} ${inset}) scale(${scale})">
    <circle cx="32" cy="22" r="20" fill="url(#glow)"/>
    <path d="M29 15 Q26 12 29 9 Q32 6 29 3 M36 14 Q33 11 36 8" fill="none" stroke="#9b9289" stroke-width="2.2" stroke-linecap="round" opacity=".8"/>
    <path d="M5 54 L24 21 L28 25 L32 22 L36 25 L40 21 L59 54 Z" fill="url(#rock)" stroke="#e9e4dd" stroke-width="2.4" stroke-linejoin="round"/>
    <path d="M24 21 Q32 27 40 21 L36 25 L32 22 L28 25 Z" fill="#ffb347"/>
    <path d="M31 24 Q29 33 32 40 Q34 46 30 53" fill="none" stroke="#ff6a2a" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M32 24 Q33 30 32 34" fill="none" stroke="#ffb347" stroke-width="1.4" stroke-linecap="round"/>
  </g>
</svg>
`;
}

/** Every PNG: its file, its size in pixels and its drawing. */
const PNGS = [
  { file: 'icon-32.png', size: 32, svg: icon() },
  { file: 'apple-touch-icon.png', size: 180, svg: icon({ round: 0 }) },
  { file: 'icon-192.png', size: 192, svg: icon() },
  { file: 'icon-512.png', size: 512, svg: icon() },
  { file: 'icon-maskable-512.png', size: 512, svg: icon({ inset: 10, round: 0 }) },
];

await mkdir(out, { recursive: true });
await writeFile(`${out}favicon.svg`, icon());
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
