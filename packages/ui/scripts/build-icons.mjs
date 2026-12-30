// Draws the app icon: the top-bar `Logo` of ui/glyph.tsx exactly (its twin-peaked volcano outline in
// light ink and the one straight ember V, its right arm shorter, pointing into the notch crater) on
// basalt. Writes static/icons/: the SVG favicon and the PNG fallbacks the manifest and iOS use. The PNGs
// are committed; rerun this after changing the drawing: `node scripts/build-icons.mjs`. Playwright (a
// root dev dependency) rasterizes the SVG.
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const out = fileURLToPath(new URL('../static/icons/', import.meta.url));

/** The theme's basalt colours (styles.css): the raised surface (`--rs`) the tile sits on, ink and ember. */
const BG = '#1c1a18';
const INK = '#e9e4dd';
const EM = '#ff6a2a';

/** The Logo's paths, in its own 20×18 viewBox: the same as `Logo` draws them. */
const MOUNTAIN = 'M1.5 16.5 L7.5 5 L10 8.5 L12.5 5 L18.5 16.5 Z';
const EMBER = 'M7.9 0.9 L10 5 L11.6 1.9';
/** Logo units → icon grid units, and the drawing's centre in Logo units. */
const FIT = 2.7;
const CENTRE = { x: 10, y: 8.7 };

/** Stroke widths in Logo units: the Logo's own, and a little bolder for 32px and 16px. */
const STROKES = {
  normal: { mountain: 1.2, ember: 1.3 },
  px32: { mountain: 1.4, ember: 1.5 },
  px16: { mountain: 1.6, ember: 1.7 },
};

/**
 * The icon on a 64×64 grid. `inset` shrinks the drawing towards the centre, so a maskable icon keeps
 * it inside the safe circle (80% of the size); `round` rounds the tile's corners. `strokes` only
 * thickens the lines for small sizes; the shape is the same at every size.
 */
function icon({ inset = 0, round = 14, strokes = STROKES.normal } = {}) {
  const scale = ((64 - 2 * inset) / 64) * FIT;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="${round}" fill="${BG}"/>
  <g transform="translate(32 32) scale(${scale}) translate(${-CENTRE.x} ${-CENTRE.y})" fill="none">
    <path d="${MOUNTAIN}" stroke="${INK}" stroke-width="${strokes.mountain}" stroke-linejoin="round"/>
    <path d="${EMBER}" stroke="${EM}" stroke-width="${strokes.ember}" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
</svg>
`;
}

/** Every PNG: its file, its size in pixels and its drawing. */
const PNGS = [
  { file: 'icon-32.png', size: 32, svg: icon({ strokes: STROKES.px32 }) },
  { file: 'apple-touch-icon.png', size: 180, svg: icon({ round: 0 }) },
  { file: 'icon-192.png', size: 192, svg: icon() },
  { file: 'icon-512.png', size: 512, svg: icon() },
  { file: 'icon-maskable-512.png', size: 512, svg: icon({ inset: 10, round: 0 }) },
];

await mkdir(out, { recursive: true });
await writeFile(`${out}favicon.svg`, icon({ strokes: STROKES.px16 }));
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
