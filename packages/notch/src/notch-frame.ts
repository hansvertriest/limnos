/**
 * @entity notch-frame
 * @holds One frame of the notch in art pixels (1 per pt): its bounds and an ordered list of primitives (rects, pixel runs and text in the block or the mono face), each with a named tone (lava, ember, crust, obsidian, basalt, ash, rock, ink, fissure and their shades) and, for the panel's cooling after an eruption, a heat the renderer tints it with.
 * @invariant Tones only, never colours: the renderer owns the palette.
 * @invariant Every primitive stays inside the bounds.
 */

/** The palette's names. Each family runs from its brightest shade to its darkest. */
export type NotchTone =
  // Lava, hottest first: the ramp molten rock cools along.
  | 'glow' | 'lava' | 'ember' | 'magma' | 'char' | 'crust' | 'crust-deep'
  // Obsidian: a step or run set to glass (FORGED).
  | 'glass' | 'obsidian' | 'obsidian-dark' | 'obsidian-deep'
  // Grey basalt: a reused step.
  | 'basalt-hi' | 'basalt' | 'basalt-dark'
  // The mountain's rock and the panel's pits.
  | 'rock-hi' | 'rock-lit' | 'rock' | 'rock-mid' | 'rock-dark' | 'rock-deep' | 'rock-shadow' | 'pit' | 'pit-deep' | 'slot' | 'void'
  // Ash and smoke.
  | 'ash-hi' | 'ash' | 'ash-mid' | 'ash-dark'
  // Text, and a ticker character cooling from lava to ash.
  | 'ink' | 'ink-title' | 'ink-soft' | 'ink-cool' | 'ink-dim' | 'cooling' | 'ash-text' | 'ash-text-pale'
  // A crack: CRACKED.
  | 'fissure' | 'fissure-dark' | 'scar'
  // The fake notch's camera.
  | 'camera' | 'lens';

export interface NotchBounds {
  readonly width: number;
  readonly height: number;
}

/** The two text faces: `block` the bitmap pixel font (scaled by `size`), `mono` a monospaced face of `size` px. */
export type NotchFace = 'block' | 'mono';

export type NotchPrimitive =
  | { readonly kind: 'rect'; readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly tone: NotchTone; readonly heat?: number }
  /** Single pixels of one tone, as flat x, y pairs. */
  | { readonly kind: 'pixels'; readonly tone: NotchTone; readonly points: readonly number[]; readonly heat?: number }
  | {
    readonly kind: 'text'; readonly x: number; readonly y: number; readonly text: string; readonly tone: NotchTone;
    readonly face: NotchFace; readonly size: number; readonly bold?: boolean; readonly heat?: number;
  };

export interface NotchFrame {
  readonly bounds: NotchBounds;
  readonly primitives: readonly NotchPrimitive[];
}

/** Letters the block font draws 5 pixels wide; every other glyph is 3 wide and 5 tall. */
const WIDE_GLYPHS = new Set(['K', 'M', 'N', 'W']);
/** A mono character's advance, as a share of its size. The renderer draws each character at this advance. */
export const MONO_ADVANCE = 0.6;

/** Text width in art pixels. */
export function textWidth(text: string, face: NotchFace, size: number): number {
  if (text === '') {
    return 0;
  }
  if (face === 'mono') {
    return Math.round(text.length * size * MONO_ADVANCE);
  }
  const units = [...text.toUpperCase()].reduce((sum, ch) => sum + (WIDE_GLYPHS.has(ch) ? 5 : 3) + 1, 0) - 1;
  return units * size;
}

/** Whether the block font draws a character 5 wide (the renderer asks too). */
export function isWideGlyph(ch: string): boolean {
  return WIDE_GLYPHS.has(ch);
}

interface Clip {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/**
 * Builds a frame: pixels, rects and text, clipped to the bounds (and to a clip rect while one is
 * set), consecutive pixels of one tone merged into one run. A Builder, so the scene never holds
 * half a frame.
 */
export class NotchFrameBuilder {
  private readonly primitives: NotchPrimitive[] = [];
  private clipRect: Clip;
  /** The heat stamped on what is drawn now (the panel cooling after an eruption). */
  public heat = 0;

  constructor(private readonly bounds: NotchBounds) {
    this.clipRect = { x0: 0, y0: 0, x1: bounds.width, y1: bounds.height };
  }

  /** Clips what follows to a rect (within the bounds); null clears it. */
  public clip(rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number } | null): void {
    const { width, height } = this.bounds;
    this.clipRect = rect === null
      ? { x0: 0, y0: 0, x1: width, y1: height }
      : { x0: Math.max(0, rect.x), y0: Math.max(0, rect.y), x1: Math.min(width, rect.x + rect.w), y1: Math.min(height, rect.y + rect.h) };
  }

  public px(x: number, y: number, tone: NotchTone | null): void {
    if (tone === null) {
      return;
    }
    const rx = Math.round(x);
    const ry = Math.round(y);
    const c = this.clipRect;
    if (rx < c.x0 || ry < c.y0 || rx >= c.x1 || ry >= c.y1) {
      return;
    }
    const last = this.primitives.at(-1);
    if (last?.kind === 'pixels' && last.tone === tone && (last.heat ?? 0) === this.heat) {
      (last.points as number[]).push(rx, ry);
      return;
    }
    this.primitives.push({ kind: 'pixels', tone, points: [rx, ry], ...this.heated() });
  }

  public rect(x: number, y: number, w: number, h: number, tone: NotchTone | null): void {
    if (tone === null) {
      return;
    }
    const c = this.clipRect;
    const x0 = Math.max(c.x0, Math.round(x));
    const y0 = Math.max(c.y0, Math.round(y));
    const x1 = Math.min(c.x1, Math.round(x) + Math.round(w));
    const y1 = Math.min(c.y1, Math.round(y) + Math.round(h));
    if (x1 <= x0 || y1 <= y0) {
      return;
    }
    this.primitives.push({ kind: 'rect', x: x0, y: y0, w: x1 - x0, h: y1 - y0, tone, ...this.heated() });
  }

  /**
   * Text from (x, y), its top left (or its right edge or centre by `align`); text that doesn't fit
   * the clip is dropped whole. Returns its width.
   */
  public text(text: string, x: number, y: number, tone: NotchTone, face: NotchFace, size: number, options: { readonly bold?: boolean; readonly align?: 'left' | 'center' | 'right' } = {}): number {
    const width = textWidth(text, face, size);
    const height = face === 'block' ? 5 * size : Math.ceil(size * 1.2);
    const left = Math.round(options.align === 'right' ? x - width : options.align === 'center' ? x - width / 2 : x);
    const top = Math.round(y);
    const c = this.clipRect;
    if (text === '' || left < c.x0 || top < c.y0 || left + width > c.x1 || top + height > c.y1) {
      return width;
    }
    this.primitives.push({ kind: 'text', x: left, y: top, text, tone, face, size, ...options.bold === true ? { bold: true } : {}, ...this.heated() });
    return width;
  }

  public build(): NotchFrame {
    return { bounds: this.bounds, primitives: this.primitives };
  }

  private heated(): { readonly heat?: number } {
    return this.heat > 0.02 ? { heat: Math.min(1, this.heat) } : {};
  }
}

/** Cuts text to fit a width in the mono face, with an ellipsis. */
export function fitText(text: string, maxWidth: number, size: number): string {
  if (textWidth(text, 'mono', size) <= maxWidth) {
    return text;
  }
  const fits = Math.max(0, Math.floor(maxWidth / (size * MONO_ADVANCE)) - 1);
  return fits <= 0 ? '' : `${text.slice(0, fits)}…`;
}
