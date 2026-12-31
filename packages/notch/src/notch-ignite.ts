/**
 * The run-start flare (a8, concept A), as notch-scene draws it: a small tick timeline per ignite of
 * notch-view-state and the pieces of each phase, collapsed and in the panel, that the scene composes.
 * The flare's beats on a 2 s timeline u ∈ 0..1 (breath in to 0.15, blast to 0.4, the column from
 * 0.45, the name from 0.55, settled at 1) plus a 2.5 s name hold; a queued ignite starts its
 * timeline at the blast. Its own seeded fire (bombs, the jet under the lip, embers) stays within the
 * fall zone and out of a real notch. A name wider than the ear scrolls as a marquee rather than
 * widening the ear: the window is sized once. Under reduced motion: no particles, no shake, no
 * scroll, one flash of the lip, then the settled state with the name held while the ignite lasts.
 * Part of notch-scene, like notch-art: it paints with the art's pieces and the scene owns the frame.
 * @mechanic notch-scene
 */
import type { Random } from '@limnos/ui/browser-kit';
import { noise, ramp } from './notch-art';
import type { Painter } from './notch-art';
import { isWideGlyph, textWidth } from './notch-frame';
import type { NotchTone } from './notch-frame';
import type { NotchIgnite as IgniteEvent, NotchViewState } from './notch-view-state';

/** Ticks per second, as the scene steps. */
const FPS = 12;
/** The flare, in ticks (2 s). */
export const FLARE_TICKS = 2 * FPS;
/** The name's hold in the ear after the flare settled, in ticks (2.5 s). */
const HOLD_TICKS = 30;
/** The beats on the flare's timeline u. */
const BEAT = { blast: 0.15, column: 0.45, name: 0.55, panelName: 0.6 } as const;
/** Where a queued flare starts its timeline: at the blast, its wind-up skipped. */
const SKIP = BEAT.blast;
/** Ticks the lip flashes under reduced motion. */
const FLASH_TICKS = 6;
/** The ear's room for a word, in pt: the window's ear room less its padding. */
export const EAR_WORD = 86;
/** The block size of the ear's word, as FORGED's. */
const EAR_SIZE = 2;
const WORD = 'IGNITED';
/** Ticks a scrolling name rests on its start before it scrolls. */
const MARQUEE_REST = 6;
/** The gap between the end of a scrolling name and its start coming round again, in pt. */
const MARQUEE_GAP = 24;

/** Where the collapsed notch sits in the window. */
export interface IgniteLayout {
  readonly cx: number;
  readonly nx: number;
  readonly ne: number;
  readonly mb: number;
  /** The bottom of the lava lip. */
  readonly lb: number;
  /** How far under the lip falling fire may reach. */
  readonly fall: number;
  readonly real: boolean;
}

/** A run's strata column while it flares: hidden (count 0), or its first `count` layers, white hot while `flash`. */
export interface IgniteColumn {
  readonly count: number;
  readonly flash: boolean;
}

/** A run's cone in the panel while it flares. */
export interface IgniteCone {
  readonly hidden: boolean;
  /** 0..1: how far it has risen out of the crack. */
  readonly rise: number;
  readonly level: number;
  /** How many vents show. */
  readonly vents: number;
}

/** A run's name in the panel while it flares: the typed part and its tone, and whether the lines under it show yet. */
export interface IgniteName {
  readonly text: string;
  readonly tone: NotchTone;
  readonly rest: boolean;
}

interface Flare {
  readonly event: IgniteEvent;
  /** The tick its timeline (u = 0) starts on. */
  readonly t0: number;
  readonly skip: number;
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  readonly life: number;
  readonly kind: 'bomb' | 'jet' | 'ember';
}

/** A cone's box in panel coordinates. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const GRAVITY = { bomb: 0.2, jet: 0.12, ember: 0 } as const;

/** The run-start flare: a small timeline per ignite, drawn in pieces the scene composes. */
export class NotchIgnite {
  private flares: Flare[] = [];
  /** The runs whose flare played out while the state still lists them: never played twice. */
  private readonly played = new Set<string>();
  private t = 0;
  private sparks: Spark[] = [];
  private panelSparks: Spark[] = [];
  /** Each flaring run's cone box in the panel, where its pillar's fire flies from. */
  private readonly aims = new Map<string, { readonly box: Box; readonly top: number }>();

  constructor(private readonly layout: IgniteLayout, private readonly random: Random, private readonly reducedMotion: boolean) {}

  /** Whether a flare is playing or holding its name. */
  public get active(): boolean {
    return this.flares.some(f => this.u(f) >= 0);
  }

  /** A reduced-motion flash is on screen: the page shows it a moment before it settles. */
  public get holding(): boolean {
    return this.reducedMotion && this.flares.some(f => this.t >= f.t0 && this.t - f.t0 < FLASH_TICKS);
  }

  /** Follows the state's ignites and moves the flare's fire one tick. */
  public step(state: NotchViewState, t: number): void {
    this.t = t;
    const tick = 1000 / FPS;
    const live = new Map(state.ignites.map(event => [event.runId, event]));
    for (const id of [...this.played]) {
      if (!live.has(id)) {
        this.played.delete(id);
      }
    }
    for (const f of this.flares) {
      if (live.has(f.event.runId) && !this.reducedMotion && this.u(f) >= 1 + HOLD_TICKS / FLARE_TICKS) {
        this.played.add(f.event.runId);
      }
    }
    this.flares = this.flares
      .filter(f => live.has(f.event.runId) && !this.played.has(f.event.runId))
      .map(f => ({ ...f, event: live.get(f.event.runId) ?? f.event }));
    for (const event of state.ignites) {
      if (!this.played.has(event.runId) && !this.flares.some(f => f.event.runId === event.runId)) {
        const skip = event.queued ? SKIP : 0;
        const flare = { event, t0: t - Math.round(event.ageMs / tick), skip };
        // A flare found long over (the page just opened) is not played.
        if (this.u(flare) < 1 + HOLD_TICKS / FLARE_TICKS) {
          this.flares.push(flare);
        }
      }
    }
    if (!this.reducedMotion) {
      for (const flare of this.flares) {
        this.spawn(flare);
      }
    }
    this.sparks = this.move(this.sparks, s => s.y < this.layout.lb + this.layout.fall);
    this.panelSparks = this.move(this.panelSparks, () => true);
  }

  /* ---------- collapsed ---------- */

  /** How the lip burns: dimmed for the breath in, white hot for the blast, one flash under reduced motion. */
  public lip(): { readonly dark: number; readonly boost: number } {
    let dark = 0;
    let boost = 0;
    for (const f of this.flares) {
      if (this.reducedMotion) {
        boost = Math.max(boost, this.t >= f.t0 && this.t - f.t0 < FLASH_TICKS ? 1.1 : 0);
        continue;
      }
      const u = this.u(f);
      if (u < 0) {
        continue;
      }
      if (u < BEAT.blast) {
        dark = Math.max(dark, seg(u, 0, BEAT.blast) * 0.75);
      }
      boost = Math.max(boost, u < BEAT.blast ? 0 : u < 0.4 ? 1.1 : 1.1 * (1 - seg(u, 0.4, 0.8)));
    }
    return { dark, boost };
  }

  /** The tremble, ±1 pt: late in the breath in and through the blast. */
  public shakeX(): number {
    if (this.reducedMotion) {
      return 0;
    }
    const trembling = this.flares.some(f => {
      const u = this.u(f);
      return u > 0.07 && u < 0.4;
    });
    return trembling ? (this.t % 2 === 1 ? 1 : -1) : 0;
  }

  /** A flaring run's strata column of `steps` layers (3 before its steps are known), or null to draw it as usual. */
  public column(runId: string, steps: number): IgniteColumn | null {
    const f = this.flare(runId);
    if (f === undefined) {
      return null;
    }
    const u = this.u(f);
    if (u >= 1) {
      return null;
    }
    if (u < BEAT.column) {
      return { count: 0, flash: false };
    }
    return { count: Math.max(1, Math.ceil((steps > 0 ? steps : 3) * seg(u, BEAT.column, 0.7))), flash: u < 0.85 };
  }

  /** The ear's width for the word, or null when no flare speaks. */
  public earWidth(): number | null {
    const word = this.word();
    return word === null ? null : Math.min(EAR_WORD, textWidth(word.text, 'block', EAR_SIZE));
  }

  /** IGNITED, then the newest flare's name: typed in hot, or scrolled through the ear when it doesn't fit. */
  public drawEar(p: Painter, x: number, y: number): void {
    const word = this.word();
    if (word === null) {
      return;
    }
    const loop = textWidth(word.text, 'block', EAR_SIZE) + MARQUEE_GAP;
    // The marquee shows the name's start, rests, then scrolls left 2 pt a tick and comes round again.
    const offset = word.scroll === null ? 0 : -((Math.max(0, word.scroll - MARQUEE_REST) * 2) % loop);
    const copies = word.scroll === null ? [0] : [0, loop];
    for (const copy of copies) {
      let cx = x + offset + copy;
      [...word.text].forEach((ch, i) => {
        const w = (isWideGlyph(ch) ? 5 : 3) * EAR_SIZE;
        const tone = word.tone(i);
        // A glyph shows only whole inside the ear: the marquee steps a letter in at a time.
        if (tone !== null && ch !== ' ' && cx >= x && cx + w <= x + EAR_WORD) {
          p.block(ch, cx, y, tone, EAR_SIZE);
        }
        cx += w + EAR_SIZE;
      });
    }
  }

  /** The flame wings licking up both ears over the menu bar during the blast. */
  public drawWings(p: Painter, dx: number): void {
    const { nx, ne, lb } = this.layout;
    for (const f of this.flares) {
      const u = this.u(f);
      if (this.reducedMotion || u < BEAT.blast || u >= 0.6) {
        continue;
      }
      const intensity = u < 0.35 ? ease(seg(u, BEAT.blast, 0.2)) : 1 - seg(u, 0.35, 0.6);
      const reach = 74 * ease(seg(u, BEAT.blast, 0.24));
      const height = (d: number): number => (d > reach ? 0 : Math.round(intensity * (lb - 2) * Math.pow(1 - d / reach, 0.7) * (0.5 + 0.5 * noise(d, 0, this.t * 1.4))));
      this.flameUp(p, nx - Math.round(reach), nx + 8, x => height(Math.max(0, nx + 8 - x)), this.t, dx);
      this.flameUp(p, ne - 8, ne + Math.round(reach), x => height(Math.max(0, x - ne + 8)), this.t + 3, dx);
    }
  }

  /** The bombs, the jet under the lip and the embers drawn in on the breath. */
  public drawParticles(p: Painter): void {
    for (const s of this.sparks) {
      const a = s.age;
      if (s.kind === 'jet') {
        const tone: NotchTone = a < 2 ? 'glow' : a < 4 ? 'lava' : a < 6 ? 'ember' : 'magma';
        this.hot(p, s.x, s.y, tone);
        this.hot(p, s.x + 1, s.y, tone);
      } else if (s.kind === 'bomb') {
        this.hot(p, s.x, s.y, a < 3 ? 'glow' : a < 7 ? 'lava' : a < 11 ? 'ember' : a < 15 ? 'magma' : 'char');
        if (a < 7) {
          this.hot(p, s.x - Math.sign(s.vx), s.y - Math.sign(s.vy), 'ember');
        }
      } else {
        const f = a / s.life;
        this.hot(p, s.x, s.y, f < 0.4 ? 'lava' : f < 0.75 ? 'ember' : 'magma');
      }
    }
  }

  /* ---------- the panel ---------- */

  /** A flaring run's cone, or null to draw it as usual. */
  public cone(runId: string, steps: number): IgniteCone | null {
    const f = this.flare(runId);
    if (f === undefined || this.u(f) >= 1) {
      return null;
    }
    const u = this.u(f);
    return { hidden: u < 0.4, rise: ease(seg(u, 0.4, 0.7)), level: 0.04 + 0.12 * seg(u, 0.55, 0.9), vents: Math.floor(steps * seg(u, 0.7, 0.92)) };
  }

  /** A flaring run's name, typed in hot from 0.6; null to draw it as usual. */
  public name(runId: string, full: string): IgniteName | null {
    const f = this.flare(runId);
    if (f === undefined) {
      return null;
    }
    const u = this.u(f);
    if (u >= 0.95) {
      return null;
    }
    if (u < BEAT.panelName) {
      return { text: '', tone: 'glow', rest: false };
    }
    const typed = Math.floor((u - BEAT.panelName) * FLARE_TICKS * 2) + 1;
    return { text: full.slice(0, typed), tone: typed < full.length + 3 ? 'glow' : 'lava', rest: typed > full.length };
  }

  /** The crack, the fire pillar and the bombs of a flaring run, over its cone box (panel coordinates). */
  public drawPanel(p: Painter, runId: string, box: Box, top: number): void {
    const f = this.flare(runId);
    if (f === undefined || this.reducedMotion) {
      return;
    }
    this.aims.set(runId, { box, top });
    const u = this.u(f);
    const t = this.t;
    const base = box.y + box.h;
    const mid = Math.round(box.x + box.w / 2);
    if (u >= 0.08 && u < 0.5) {
      const w = Math.round(box.w * 0.7 * ease(seg(u, 0.08, 0.2)));
      for (let x = -w; x <= w; x++) {
        p.px(mid + x, base, (x + t) % 3 !== 0 ? 'fissure' : 'glow');
        if (Math.abs(x) < w / 3) {
          p.px(mid + x, base - 1, 'lava');
        }
      }
    }
    const intensity = u < 0.2 ? 0 : u < 0.45 ? ease(seg(u, 0.2, 0.25)) : 1 - seg(u, 0.45, 0.66);
    if (intensity > 0) {
      const from = Math.round(top + (1 - intensity) * (base - top - 7));
      for (let y = from; y < base; y++) {
        const hw = Math.round((box.w * 0.22 + 3) * intensity * (0.6 + 0.5 * noise(y, 0, t * 1.6)) * (0.55 + 0.45 * (y - from) / Math.max(1, base - from)));
        for (let x = -hw; x <= hw; x++) {
          const k = 1 - Math.abs(x) / (hw + 1);
          p.px(mid + x, y, ramp(0.35 + 0.75 * k * (0.75 + 0.3 * noise(x, y, t))));
        }
      }
    }
    for (const s of this.panelSparks) {
      if (s.kind === 'bomb') {
        p.px(s.x, s.y, s.age < 3 ? 'glow' : s.age < 7 ? 'lava' : s.age < 11 ? 'ember' : s.age < 15 ? 'magma' : 'char');
      } else {
        p.px(s.x, s.y, s.age < 4 ? 'lava' : s.age < 8 ? 'ember' : 'magma');
      }
    }
  }

  /** The ticker row's IGNITED banner: the newest flare past its blast, its age in ticks since then. */
  public banner(): { readonly event: IgniteEvent; readonly age: number } | null {
    const f = [...this.flares].reverse().find(flare => this.u(flare) >= BEAT.blast);
    return f === undefined ? null : { event: f.event, age: Math.max(0, Math.round((this.u(f) - BEAT.blast) * FLARE_TICKS)) };
  }

  /* ---------- timing and fire ---------- */

  /** The flare's timeline: below 0 while it waits, 1 when settled; at least 1 under reduced motion once started. */
  private u(f: Flare): number {
    if (this.t < f.t0) {
      return -1;
    }
    const u = f.skip + (this.t - f.t0) / FLARE_TICKS;
    return this.reducedMotion ? Math.max(1, u) : u;
  }

  private flare(runId: string): Flare | undefined {
    return this.flares.find(f => f.event.runId === runId && this.u(f) >= 0);
  }

  /** The ear's word: the newest flare past its blast, IGNITED until the name beat, then its name. */
  private word(): { readonly text: string; readonly tone: (i: number) => NotchTone | null; readonly scroll: number | null } | null {
    const f = [...this.flares].reverse().find(flare => this.u(flare) >= 0.18);
    if (f === undefined) {
      return null;
    }
    const u = this.u(f);
    const t = this.t;
    if (u < BEAT.name) {
      return { text: WORD, tone: () => (t % 4 < 2 ? 'glow' : 'lava'), scroll: null };
    }
    const text = earText(f.event.doc ?? f.event.pipeline);
    const since = Math.floor((u - BEAT.name) * FLARE_TICKS);
    if (textWidth(text, 'block', EAR_SIZE) > EAR_WORD) {
      return { text, tone: () => (t % 24 < 2 ? 'glow' : 'lava'), scroll: this.reducedMotion ? null : since };
    }
    const typed = this.reducedMotion ? text.length : since * 2 + 1;
    return { text, tone: i => (i >= typed ? null : typed - i < 4 && !this.reducedMotion ? 'glow' : 'lava'), scroll: null };
  }

  private spawn(f: Flare): void {
    const u = this.u(f);
    if (u < 0) {
      return;
    }
    const { cx, nx, ne, lb } = this.layout;
    const at = (beat: number): boolean => u >= beat && u - 1 / FLARE_TICKS < beat;
    if (u < BEAT.blast) {
      // The breath in: embers drawn toward the crater from both sides.
      const side = this.random() < 0.5 ? -1 : 1;
      this.sparks.push(this.spark('ember', side < 0 ? nx - 10 - this.random() * 40 : ne + 10 + this.random() * 40, 6 + this.random() * 26, -side * 2.4, (lb - 24) / 12, 9));
    }
    if (at(BEAT.blast)) {
      for (let i = 0; i < 36; i++) {
        const side = i % 2 === 1 ? -1 : 1;
        this.sparks.push(this.spark('bomb', side < 0 ? nx + 2 : ne - 2, lb - 3, side * (0.8 + this.random() * 3.4), -(0.6 + this.random() * 2.6), 22));
      }
    }
    if (u >= BEAT.blast && u < 0.38) {
      for (let i = 0; i < 5; i++) {
        this.sparks.push(this.spark('jet', cx - 70 + this.random() * 140, lb, (this.random() - 0.5) * 0.4, 0.8 + this.random() * 2, Math.round(7 + this.random() * 4)));
      }
    }
    const aim = this.aims.get(f.event.runId);
    if (aim === undefined) {
      return;
    }
    const mid = aim.box.x + aim.box.w / 2;
    const base = aim.box.y + aim.box.h;
    if (at(0.2)) {
      for (let i = 0; i < 26; i++) {
        this.panelSparks.push(this.spark('bomb', mid, base - 2, (this.random() - 0.5) * 6, -(1.2 + this.random() * 3), 22));
      }
    }
    if (u >= 0.2 && u < 0.6) {
      for (let i = 0; i < 4; i++) {
        this.panelSparks.push(this.spark('ember', mid + (this.random() - 0.5) * aim.box.w * 0.5, aim.top + this.random() * (base - aim.top), (this.random() - 0.5) * 1.4, -(0.4 + this.random()), 12));
      }
    }
  }

  private spark(kind: Spark['kind'], x: number, y: number, vx: number, vy: number, life: number): Spark {
    return { kind, x, y, vx, vy, age: 0, life };
  }

  private move(list: Spark[], keep: (s: Spark) => boolean): Spark[] {
    return list.filter(s => {
      s.age++;
      s.vy += GRAVITY[s.kind];
      s.x += s.vx;
      s.y += s.vy;
      if (s.kind === 'ember') {
        s.x += (this.random() - 0.5) * 0.4;
      }
      return s.age < s.life && keep(s);
    });
  }

  private flameUp(p: Painter, x0: number, x1: number, heightAt: (x: number) => number, t: number, dx: number): void {
    const base = this.layout.lb;
    for (let x = x0; x <= x1; x++) {
      const h = heightAt(x);
      for (let r = 0; r < h; r++) {
        this.hot(p, x + dx, base - 1 - r, ramp((1 - (r / Math.max(1, h)) * 0.85) * (0.75 + 0.35 * noise(x, r, t))));
      }
    }
  }

  /** A pixel of fire, never inside a real notch: those pixels don't exist. */
  private hot(p: Painter, x: number, y: number, tone: NotchTone | null): void {
    const { nx, ne, mb, real } = this.layout;
    const rx = Math.round(x);
    if (real && rx >= nx && rx < ne && Math.round(y) < mb) {
      return;
    }
    p.px(rx, y, tone);
  }
}

/** A name as the block font can spell it: upper case, `_` as `-`, anything else it lacks as a space. */
export function earText(name: string): string {
  return name.toUpperCase().replace(/_/g, '-').replace(/[^A-Z0-9 \-/+!·.:$]/g, ' ');
}

function seg(u: number, a: number, b: number): number {
  return Math.min(1, Math.max(0, (u - a) / (b - a)));
}

function ease(x: number): number {
  return 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
}
