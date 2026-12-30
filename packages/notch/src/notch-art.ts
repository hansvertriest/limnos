/**
 * The notch's pixel-art pieces: a painter with an offset over the frame builder, and the
 * volcano's sprites drawn from code (the magma cone, a numbered vent, a lava tube, a lava bomb, the
 * ash pile, an obsidian shard, the shard rack, a recent run's slab, the Limnos mark). Pure: what
 * moves comes in as the tick `t`, what varies is a hash of position and tick.
 * @mechanic notch-scene
 */
import { textWidth } from './notch-frame';
import type { NotchFace, NotchFrameBuilder, NotchTone } from './notch-frame';
import type { NotchStepStatus } from './notch-view-state';

/** A deterministic value in [0, 1) for a cell and a tick. */
export function hash(x: number, y: number, t = 0): number {
  let h = Math.imul(Math.round(x) * 374761393 + Math.round(y) * 668265263 + Math.round(t) * 2147483647, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000;
}

/** Smooth lava noise in [0, 1]. */
export function noise(x: number, y: number, t: number): number {
  return (Math.sin(x * 0.9 + t * 0.7 + y * 1.3) * Math.sin(x * 0.23 - t * 0.31 + y * 0.5) + 0.4 * Math.sin(x * 3.1 + y * 2.3 + t * 0.2)) * 0.5 + 0.5;
}

/** Molten rock by temperature: white hot, lava, ember, magma, char; null when it is too cool to glow. */
export function ramp(v: number): NotchTone | null {
  if (v > 0.92) {
    return 'glow';
  }
  if (v > 0.72) {
    return 'lava';
  }
  if (v > 0.5) {
    return 'ember';
  }
  if (v > 0.32) {
    return 'magma';
  }
  return v > 0.16 ? 'char' : null;
}

/** A just-ended run's glow, by its age in ticks. */
export function hotTone(age: number): NotchTone | null {
  if (age >= 40) {
    return null;
  }
  return age < 8 ? 'glow' : age < 20 ? 'lava' : 'ember';
}

export const ASH: readonly NotchTone[] = ['ash', 'ash-mid', 'ash-dark'];

/** Draws onto a frame builder with an offset, so a layout written for one notch fits any. */
export class Painter {
  constructor(public readonly b: NotchFrameBuilder, public ox = 0, public oy = 0) {}

  public px(x: number, y: number, tone: NotchTone | null): void {
    this.b.px(x + this.ox, y + this.oy, tone);
  }

  public rect(x: number, y: number, w: number, h: number, tone: NotchTone | null): void {
    this.b.rect(x + this.ox, y + this.oy, w, h, tone);
  }

  public mono(text: string, x: number, y: number, tone: NotchTone, size: number, options: { readonly bold?: boolean; readonly align?: 'left' | 'center' | 'right' } = {}): number {
    return this.b.text(text, x + this.ox, y + this.oy, tone, 'mono', size, options);
  }

  public block(text: string, x: number, y: number, tone: NotchTone, size: number): number {
    return this.b.text(text, x + this.ox, y + this.oy, tone, 'block', size);
  }

  public width(text: string, face: NotchFace, size: number): number {
    return textWidth(text, face, size);
  }
}

export type ConeState = 'run' | 'banked' | 'forged' | 'cracked' | 'cold';

export interface ConeMarks {
  readonly surf: number;
  readonly spoutX: number;
  readonly spoutY: number;
  readonly emit: number;
  readonly ex0: number;
  readonly ex1: number;
}

/** A bubble on a cone's lava: where across (0..1) and how old. */
export interface Bubble {
  readonly u: number;
  readonly age: number;
}

/** The magma cone in cross-section: the chamber fills with magma as the run progresses (`level` 0..1), lava runs down its right flank. */
export function cone(p: Painter, x: number, y: number, w: number, h: number, level: number, state: ConeState, t: number, bubbles: readonly Bubble[] = []): ConeMarks {
  const cx = x + w / 2;
  const top = w * 0.16;
  const half = (r: number): number => top + (w / 2 - top) * Math.pow(r / (h - 1), 0.85);
  const inner = (r: number): number => Math.max(0, half(r) - 3 - r * 0.12);
  const surf = Math.round(y + h - 3 - level * (h - 6));
  for (let r = 0; r < h; r++) {
    const yy = y + r;
    const hw = half(r);
    const l = Math.round(cx - hw);
    const rr = Math.round(cx + hw) - 1;
    const ih = inner(r);
    for (let xx = l; xx <= rr; xx++) {
      const dx = Math.abs(xx + 0.5 - cx);
      const strata = (yy + Math.round(Math.sin(xx * 0.35) * 1.5)) % 5 === 0;
      let c: NotchTone | null = strata ? 'rock-dark' : (xx * 3 + yy * 7) % 11 !== 0 ? 'rock-shadow' : 'rock-deep';
      if (dx > hw - 1.2) {
        c = xx < cx ? 'rock-lit' : 'rock-dark';
      }
      if (r === 0) {
        c = 'rock-hi';
      }
      if (dx < ih && r > 0) {
        if (yy >= surf && level > 0) {
          const d = (yy - surf) / Math.max(1, y + h - surf);
          if (state === 'run' || state === 'banked') {
            const k = state === 'banked' ? 0.55 + 0.06 * Math.sin(t / 9) : 1;
            c = ramp((yy === surf ? 1 : 1 - d * 0.6) * k * (0.8 + 0.2 * noise(xx, yy, t))) ?? 'crust-deep';
            if (state === 'run' && yy > surf + 1 && (xx * 5 + yy * 3 + Math.floor(t / 3)) % 23 === 0) {
              c = 'crust';
            }
          } else if (state === 'forged') {
            c = yy === surf ? 'glass' : (xx + yy - t) % 13 === 0 ? 'glass' : (xx + yy) % 5 !== 0 ? 'obsidian-dark' : 'obsidian';
          } else if (state === 'cracked') {
            c = (xx * 7 + yy * 3) % 9 !== 0 ? 'scar' : 'fissure-dark';
          } else {
            c = (xx * 5 + yy) % 7 !== 0 ? 'rock-dark' : 'rock-mid';
          }
        } else {
          c = yy >= surf - 2 && state === 'run' ? 'crust-deep' : 'pit-deep';
        }
      }
      p.px(xx, yy, c);
    }
  }
  if (state === 'run') {
    for (let r = 1; r < h - 1; r++) {
      const fx = Math.round(cx + half(r)) - 2;
      p.px(fx, y + r, (((r - t * 1.5) % 6) + 6) % 6 < 3 ? 'lava' : 'ember');
      if (r % 2 === 1) {
        p.px(fx - 1, y + r, 'magma');
      }
    }
    p.rect(Math.round(cx - top), y, Math.round(top * 2), 1, t % 4 < 2 ? 'lava' : 'ember');
  } else if (state === 'banked') {
    p.rect(Math.round(cx - top + 1), y, Math.round(top * 2 - 2), 1, 'magma');
  } else if (state === 'forged') {
    p.rect(Math.round(cx - top), y, Math.round(top * 2), 1, 'obsidian');
    p.px(Math.round(cx - top) + ((t >> 1) % Math.max(1, Math.round(top * 2))), y, 'glass');
  } else if (state === 'cracked') {
    for (let r = 2; r < h - 4; r++) {
      const fx = Math.round(cx + Math.sin(r * 1.7) * 2 + (r % 3 === 0 ? 1 : 0));
      p.px(fx, y + r, 'fissure');
      p.px(fx + 1, y + r, 'fissure-dark');
    }
  } else {
    for (let i = 0; i < Math.round(top * 2); i += 2) {
      p.px(Math.round(cx - top) + i, y, 'ash-dark');
    }
  }
  for (const bubble of bubbles) {
    if (bubble.age < 5) {
      const span = Math.max(1, 2 * inner(surf - y) - 2);
      p.px(Math.round(cx - inner(surf - y) + 1 + bubble.u * span), surf - (bubble.age > 2 ? 1 : 0), bubble.age < 3 ? 'glow' : 'lava');
    }
  }
  return { surf, spoutX: Math.round(cx + half(h - 1)) - 1, spoutY: y + h - 3, emit: y, ex0: cx - top, ex1: cx + top };
}

/** A numbered vent for step `k`: obsidian when done, lava while running, grey basalt when reused, cracked when it failed. `flare` counts ticks since it finished. */
export function vent(p: Painter, x: number, y: number, w: number, h: number, status: NotchStepStatus, k: number, t: number, flare: number | null, scale: number): void {
  const jag = (i: number): number => ((i * 7 + k * 3) % 5 === 0 ? 1 : 0);
  if (status === 'skipped') {
    for (let i = 0; i < w; i += 2) {
      p.px(x + i, y, 'rock-dark');
      p.px(x + i, y + h - 1, 'rock-dark');
    }
    for (let j = 0; j < h; j += 2) {
      p.px(x, y + j, 'rock-dark');
      p.px(x + w - 1, y + j, 'rock-dark');
    }
  } else {
    for (let i = 0; i < w; i++) {
      p.px(x + i, y + jag(i), 'rock-lit');
      p.px(x + i, y + h - 1, 'rock-deep');
    }
    p.rect(x, y, 1, h, 'rock');
    p.rect(x + w - 1, y, 1, h, 'rock-deep');
  }
  const ix = x + 1;
  const iy = y + 1;
  const iw = w - 2;
  const ih = h - 2;
  for (let yy = 0; yy < ih; yy++) {
    for (let xx = 0; xx < iw; xx++) {
      if (status !== 'skipped' && yy === 0 && jag(xx + 1) === 1) {
        continue;
      }
      let c: NotchTone | null = null;
      if (status === 'pending') {
        c = (yy + Math.round(Math.sin(xx * 0.5))) % 4 === 0 ? 'pit' : 'pit-deep';
      } else if (status === 'running') {
        c = ramp(0.55 + 0.35 * noise(xx, yy, t) - yy * 0.03) ?? 'magma';
        if ((xx + Math.floor(t / 2)) % 9 < 2 && yy === 0) {
          c = 'crust';
        }
      } else if (status === 'done') {
        c = yy === 0 ? 'obsidian' : 'obsidian-dark';
        if (yy === 1 && xx === (Math.floor(t / 2) + k * 5) % Math.max(1, iw)) {
          c = 'glass';
        }
      } else if (status === 'reused') {
        c = xx % 4 === 3 ? 'basalt-dark' : yy === 0 ? 'basalt-hi' : 'basalt';
      } else if (status === 'failed') {
        c = 'scar';
      }
      p.px(ix + xx, iy + yy, c);
    }
  }
  let digit: NotchTone = 'rock-dark';
  if (status === 'running') {
    digit = t % 8 < 4 ? 'glow' : 'char';
  } else if (status === 'done') {
    digit = 'glass';
  } else if (status === 'reused') {
    digit = 'rock-shadow';
  } else if (status === 'failed') {
    let yy = iy + (ih >> 1);
    for (let xx = 0; xx < iw; xx++) {
      if (xx % 3 === 0) {
        yy = iy + (ih >> 1) + (xx % 2 === 1 ? 1 : -1);
      }
      p.px(ix + xx, yy, 'fissure');
      if (xx % 2 === 1) {
        p.px(ix + xx, yy + 1, 'fissure-dark');
      }
    }
    digit = 'fissure-dark';
  } else if (status === 'skipped') {
    digit = 'rock-shadow';
  }
  if (flare !== null && flare < 10) {
    p.rect(ix, iy, iw, ih, flare < 3 ? 'glow' : flare < 6 ? 'lava' : 'ember');
    digit = 'obsidian-dark';
  }
  const label = String(k + 1);
  const lw = p.width(label, 'block', scale);
  if (lw <= iw) {
    p.block(label, Math.round(x + w / 2 - lw / 2), Math.round(y + h / 2 - 2.5 * scale), digit, scale);
  }
}

/** A lava tube for one slice of a stack. */
export function tube(p: Painter, x: number, y: number, w: number, h: number, status: NotchStepStatus, t: number, flare: number | null): void {
  p.rect(x + 1, y, w - 2, 1, 'rock-lit');
  p.rect(x + 1, y + h - 1, w - 2, 1, 'rock-deep');
  p.rect(x, y + 1, 1, h - 2, 'rock');
  p.rect(x + w - 1, y + 1, 1, h - 2, 'rock-dark');
  for (let yy = 1; yy < h - 1; yy++) {
    for (let xx = 1; xx < w - 1; xx++) {
      let c: NotchTone;
      if (status === 'running') {
        c = ramp(0.6 + 0.35 * Math.sin(xx * 0.8 - t * 1.1 + yy)) ?? 'magma';
      } else if (status === 'done') {
        c = (xx - t) % 11 === 0 ? 'glass' : yy === 1 ? 'obsidian' : 'obsidian-dark';
      } else if (status === 'reused') {
        c = yy === 1 ? 'basalt-hi' : 'basalt';
      } else if (status === 'failed') {
        c = xx === w >> 1 || xx === (w >> 1) + 1 ? 'fissure' : 'scar';
      } else {
        c = 'slot';
      }
      if (flare !== null && flare < 10) {
        c = flare < 4 ? 'glow' : 'lava';
      }
      p.px(x + xx, y + yy, c);
    }
  }
}

/** A lava bomb: the commit icon. */
export function bomb(p: Painter, x: number, y: number): void {
  p.px(x, y + 3, 'ash-mid');
  p.px(x + 1, y + 2, 'ash');
  p.px(x + 2, y + 2, 'magma');
  p.rect(x + 3, y + 1, 4, 4, 'rock-dark');
  p.rect(x + 4, y, 2, 5, 'rock-dark');
  p.rect(x + 4, y + 1, 2, 3, 'ember');
  p.px(x + 4, y + 2, 'glow');
  p.px(x + 5, y + 1, 'lava');
}

/** The ash pile: as high as today's cost, with ash falling on it. */
export function ashPile(p: Painter, x: number, y: number, cost: number, t: number): void {
  const count = Math.min(30, Math.round(cost * 5));
  const most = Math.min(7, 1 + count / 4.5);
  for (let c = 1; c < 21; c++) {
    const height = Math.round(most * (1 - Math.abs((c - 10.5) / 10.5) ** 1.4));
    for (let k = 0; k < height; k++) {
      const q = (c * 7 + k * 13) % 9;
      p.px(x + c, y + 6 - k, q === 0 ? 'ash-hi' : q < 4 ? 'ash' : q < 7 ? 'ash-mid' : 'ash-dark');
    }
    if (height > 1 && (c * 5 + Math.floor(t / 4)) % 19 === 0) {
      p.px(x + c, y + 7 - height, 'ember');
    }
  }
  for (let i = 0; i < 4; i++) {
    p.px(x + 3 + ((i * 5 + Math.floor(t / 2)) % 17), y - 4 + ((t + i * 3) % 8), ASH[(i + t) % 3] ?? 'ash');
  }
  p.rect(x, y + 7, 22, 1, 'rock-mid');
  p.rect(x + 1, y + 8, 20, 1, 'rock-deep');
}

/** An obsidian shard standing up (a forged run), or a fissured stump (a cracked one). */
export function shard(p: Painter, x: number, y: number, ok: boolean, hot: NotchTone | null, length = 10): void {
  if (ok) {
    const body = hot ?? 'obsidian-dark';
    for (let i = 0; i < length; i++) {
      p.rect(x + (i < 2 ? 1 : 0), y + i, i < 2 ? 1 : 2, 1, body);
      if (i > 1) {
        p.px(x + 2, y + i, i % 3 !== 0 ? 'obsidian-dark' : 'obsidian-deep');
      }
    }
    p.px(x + 1, y, hot !== null ? 'glow' : 'obsidian');
    p.px(x, y + 3, hot !== null ? 'glow' : 'obsidian');
    if (hot === null) {
      p.px(x, y + 5, 'glass');
    }
    return;
  }
  for (let i = 0; i < 4; i++) {
    p.rect(x, y + i + 1, 2, 1, hot ?? 'rock-dark');
  }
  p.rect(x + 1, y + 5, 2, 1, 'fissure');
  for (let i = 6; i < length; i++) {
    p.rect(x + 1, y + i, 2, 1, 'rock-dark');
  }
  p.px(x + 2, y + 4, 'fissure-dark');
  p.px(x, y + 6, 'fissure-dark');
}

/** The rack of recent runs' shards; returns its width. */
export function rack(p: Painter, x: number, y: number, runs: readonly { readonly ok: boolean; readonly hotAge: number }[]): number {
  const n = Math.min(8, runs.length);
  runs.slice(0, n).forEach((run, k) => shard(p, x + 2 + k * 5, y + 1, run.ok, hotTone(run.hotAge), 11));
  for (let i = 0; i < n * 5 + 3; i++) {
    p.px(x + i, y + 12 + ((i * 3) % 4 === 0 ? 1 : 0), i % 3 !== 0 ? 'rock-mid' : 'rock');
  }
  p.rect(x, y + 13, n * 5 + 3, 1, 'rock-deep');
  return n * 5 + 3;
}

/** A recent run as a slab: obsidian when forged, split by a fissure when cracked. */
export function slab(p: Painter, x: number, y: number, ok: boolean, hotAge: number): void {
  const hot = hotTone(hotAge);
  p.rect(x, y + 4, 28, 1, 'rock-mid');
  if (ok) {
    for (let i = 0; i < 26; i++) {
      const th = i < 3 || i > 22 ? 1 : 2;
      p.rect(x + 1 + i, y + 4 - th, 1, th, hot ?? 'obsidian-dark');
      if (i > 2 && i < 23) {
        p.px(x + 1 + i, y + 2, hot !== null ? 'ember' : i % 7 !== 0 ? 'obsidian' : 'glass');
      }
    }
    return;
  }
  for (let i = 0; i < 11; i++) {
    p.rect(x + 1 + i, y + 2, 1, 2, hot ?? 'rock-dark');
  }
  p.rect(x + 12, y + 1, 3, 1, 'fissure');
  p.px(x + 13, y, 'ember');
  p.px(x + 14, y - 1, 'ash-mid');
  p.px(x + 13, y - 2, 'ash-dark');
  for (let i = 15; i < 27; i++) {
    p.rect(x + i, y + 2, 1, 2, 'rock-dark');
  }
  p.px(x + 12, y + 3, 'fissure-dark');
  p.px(x + 14, y + 3, 'fissure-dark');
}

/** The Limnos mark: a little volcano, smoking unless cold. */
export function mark(p: Painter, x: number, y: number, mode: 'offline' | 'idle' | 'hot', t: number): void {
  const rock: NotchTone = mode === 'offline' ? 'ash-dark' : 'rock-lit';
  p.rect(x + 3, y, 3, 1, rock);
  p.rect(x + 2, y + 1, 5, 1, rock);
  p.rect(x + 1, y + 2, 7, 2, rock);
  p.rect(x, y + 4, 9, 2, rock);
  if (mode === 'offline') {
    return;
  }
  const idle = mode === 'idle';
  p.rect(x + 3, y, 3, 1, idle ? 'magma' : 'lava');
  p.px(x + 4, y + 1, idle ? 'char' : 'ember');
  p.px(x + 5, y + 2, idle ? 'char' : 'ember');
  p.px(x + 6, y + 3, 'magma');
  p.px(x + 4 + ((t >> 2) % 3) - 1, y - 2 - ((t >> 1) % 2), 'ash-mid');
  p.px(x + 5, y - 4, 'ash-dark');
}
