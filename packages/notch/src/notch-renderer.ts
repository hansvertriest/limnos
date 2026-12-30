/**
 * @mechanic notch-renderer
 * @responsibility Paint a notch frame onto a canvas, crisp at any backing scale.
 * @hides A canvas 2D adapter: the tone → colour palette, the heat tint, the bitmap block font, the mono face drawn at the frame's fixed advance, devicePixelRatio scaling with smoothing off, and the transparent clear.
 * @interface new NotchRenderer(canvas, scale?); draw(frame).
 * @dependsOn notch-frame
 * @rejected DOM or SVG nodes per stratum and particle: hundreds of nodes reflowed at 12 fps, and no pixel-exact art.
 */
import { isWideGlyph, MONO_ADVANCE } from './notch-frame';
import type { NotchFrame, NotchPrimitive, NotchTone } from './notch-frame';
import { BLOCK_FONT, HEAT_TONES, MONO_FAMILY, PALETTE } from './notch-palette';

/** The part of a canvas the renderer uses, so tests can hand it a fake. */
export interface NotchCanvas {
  width: number;
  height: number;
  readonly style: { width: string; height: string };
  getContext(kind: '2d'): NotchContext | null;
}

export type NotchContext = Pick<CanvasRenderingContext2D,
  'setTransform' | 'clearRect' | 'fillRect' | 'fillText' | 'fillStyle' | 'font' | 'textBaseline' | 'imageSmoothingEnabled'>;

export class NotchRenderer {
  private readonly context: NotchContext;
  private readonly tints = new Map<string, string>();
  private size = { width: 0, height: 0 };

  constructor(private readonly canvas: NotchCanvas, private readonly scale = 1) {
    const context = canvas.getContext('2d');
    if (context === null) {
      throw new Error('The notch needs a 2D canvas.');
    }
    this.context = context;
  }

  public draw(frame: NotchFrame): void {
    this.fit(frame);
    const ctx = this.context;
    ctx.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, frame.bounds.width, frame.bounds.height);
    for (const primitive of frame.primitives) {
      this.paint(primitive);
    }
  }

  /** Sizes the backing store to the frame at the scale, only when it changes. */
  private fit(frame: NotchFrame): void {
    const { width, height } = frame.bounds;
    if (this.size.width === width && this.size.height === height) {
      return;
    }
    this.size = { width, height };
    this.canvas.width = Math.round(width * this.scale);
    this.canvas.height = Math.round(height * this.scale);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
  }

  private paint(p: NotchPrimitive): void {
    const ctx = this.context;
    ctx.fillStyle = this.colour(p.tone, p.heat ?? 0);
    if (p.kind === 'rect') {
      ctx.fillRect(p.x, p.y, p.w, p.h);
      return;
    }
    if (p.kind === 'pixels') {
      for (let i = 0; i + 1 < p.points.length; i += 2) {
        ctx.fillRect(p.points[i] ?? 0, p.points[i + 1] ?? 0, 1, 1);
      }
      return;
    }
    if (p.face === 'block') {
      this.blockText(p.text, p.x, p.y, p.size);
      return;
    }
    ctx.font = `${p.bold === true ? 700 : 500} ${p.size}px ${MONO_FAMILY}`;
    ctx.textBaseline = 'top';
    const advance = p.size * MONO_ADVANCE;
    [...p.text].forEach((ch, i) => ctx.fillText(ch, p.x + i * advance, p.y));
  }

  private blockText(text: string, x: number, y: number, size: number): void {
    let cx = x;
    for (const ch of text.toUpperCase()) {
      const width = isWideGlyph(ch) ? 5 : 3;
      const glyph = BLOCK_FONT[ch] ?? BLOCK_FONT[' '] ?? '';
      for (let i = 0; i < glyph.length; i++) {
        if (glyph[i] === '1') {
          this.context.fillRect(cx + (i % width) * size, y + Math.floor(i / width) * size, size, size);
        }
      }
      cx += (width + 1) * size;
    }
  }

  /** A tone's colour, tinted towards white hot, lava or ember by its heat. */
  private colour(tone: NotchTone, heat: number): string {
    const base = PALETTE[tone];
    if (heat <= 0.02) {
      return base;
    }
    const key = `${tone}@${heat.toFixed(2)}`;
    const known = this.tints.get(key);
    if (known !== undefined) {
      return known;
    }
    const hot = rgb(heat > 0.7 ? HEAT_TONES.high : heat > 0.4 ? HEAT_TONES.mid : HEAT_TONES.low);
    const share = Math.min(1, heat * 1.15);
    const tinted = `rgb(${rgb(base).map((v, i) => Math.round(v + ((hot[i] ?? v) - v) * share)).join(',')})`;
    this.tints.set(key, tinted);
    return tinted;
  }
}

function rgb(hex: string): number[] {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
}
