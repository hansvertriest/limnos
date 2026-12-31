/**
 * @mechanic notch-scene
 * @responsibility Turn notch-view-state, the notch's geometry, the expanded flag and a tick into one pixel-art notch-frame.
 * @hides A pure, seeded simulation and layout at 1 art pixel per pt. Collapsed: the lava lip below the notch with drifting crust, bubble pops when a run's message count rises, lava bombs over the menu bar and drifting ash on each burst of eruption-rhythm, drips over the rim (falling lava stays within a few pt under the lip, off the window below), a faint breathing crust when banked or dormant, the strata ear (one column per run, one layer per step: lava, obsidian or basalt) and the +n (legible, in lava) or banner word in the right ear. Panel: the header (the mark, LIMNOS, the status word, obsidian shards with a fissure for failed runs, the ash pile and today's cost) kept clear of a real notch; per run its name (the scoping doc, with the pipeline smaller in ash below it; the pipeline alone without a doc, as in the ended list and the ticker's speaker), the magma cone, numbered vents, lava tubes, the stats and the PATCH/REFORGE stamp; a +n strip beside the columns when more runs are in the fire; the ticker typing in lava and cooling to ash, or a forge line (`run ▸ step · erupting`) while no run has spoken. States: the offline and idle panels, the FORGED/CRACKED finale, the eruption on expand and the collapse back. The run-start flare (IGNITED: breath in, blast with flame wings over the menu bar, the column flashing up, the name typed or scrolled in the ear; in the panel a crack, a fire pillar and the cone rising) is timed and drawn by its NotchIgnite part (`notch-ignite.ts`); the scene asks it for the lip, the tremble, a flaring run's column, cone and name, the ear's word (it wins over +n and the banner) and the ticker's IGNITED banner.
 * @interface new NotchScene(geometry, random, { reducedMotion }); step(state, expanded) advances one tick (12 per second); frame() → notch-frame. bounds is the window the shell sizes once; holding says a reduced-motion flash should stay on screen a moment.
 * @dependsOn ui-browser-kit, eruption-rhythm, notch-view-state, notch-frame, notch-shell-protocol
 * @rejected Drawing straight from state in the page: it can't be unit-tested or seeded, and the renderer would have to know what a run is.
 */
import { EruptionRhythm } from '@limnos/ui/browser-kit';
import type { Random } from '@limnos/ui/browser-kit';
import { ASH, ashPile, bomb, cone, mark, noise, Painter, rack, ramp, shard, slab, tube, vent } from './notch-art';
import type { Bubble } from './notch-art';
import { fitText, MONO_ADVANCE, NotchFrameBuilder, textWidth } from './notch-frame';
import { NotchIgnite } from './notch-ignite';
import type { Box } from './notch-ignite';
import type { NotchBounds, NotchFrame, NotchTone } from './notch-frame';
import { notchWindowSize } from './notch-shell-protocol';
import type { NotchGeometry } from './notch-shell-protocol';
import type { NotchRun, NotchStepStatus, NotchViewState } from './notch-view-state';

/** Ticks per second. */
export const NOTCH_FPS = 12;
/** Rows of lava lip below the notch. */
const LIP = 6;
/** How far below the lip falling lava (drips, bombs) may reach: it stays at the notch, off the window under it. */
const FALL = 12;
/** The panel's right strip that says +n when more runs are in the fire than are shown. */
const OVERFLOW_STRIP = 40;
/** The prototype's panel coordinates: its centre column and its notch height. */
const P_CX = 212;
const P_MB = 37;
/** The notch's bottom corners, row by row from the bottom. */
const CORNER = [6, 4, 3, 2, 1, 1] as const;

const WORDS = {
  count: (n: number) => `${n} erupting`,
  smoulder: 'smouldering',
  dormant: 'dormant',
  off: 'the caldera is cold',
  ok: 'forged',
  bad: 'cracked',
  progress: (done: number, n: number) => `${done} of ${n} set`,
  bigOk: 'FORGED',
  bigBad: 'CRACKED',
  idleBig: 'SMOULDER',
  idleSub: 'nothing erupting',
  dormantBig: 'DORMANT',
  dormantSub: 'no runs yet',
  rack: 'obsidian shards',
  idleTick: 'a thin plume · limnos ui is up',
  coldBig: 'EXTINCT',
  cold0: 'limnos ui is not reachable',
  cold1: 'no runs, no costs, no shards until it wakes.',
  cold2: 'the notch keeps the grey crust meanwhile.',
  slices: 'tubes',
  noMsg: 'no smoke from these runs',
  heating: 'the chamber is heating up',
  erupting: 'erupting',
  banked: 'banked, waiting to resume',
  term: 'started in the terminal: no agent messages here',
  patch: 'PATCH',
  ignited: 'IGNITED',
  reforge: 'REFORGE',
} as const;

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
}

interface Seen {
  readonly messages: number;
  readonly done: number;
  readonly slicesDone: number;
  readonly commits: number;
}

type PanelMode = 'offline' | 'idle' | 'run' | 'after';

export class NotchScene {
  public readonly bounds: NotchBounds;
  private readonly rhythm: EruptionRhythm;
  private readonly cx: number;
  private readonly nx: number;
  private readonly ne: number;
  private readonly mb: number;
  /** The bottom of the collapsed shape: the notch plus its lava lip. */
  private readonly lb: number;
  private readonly px0: number;
  private readonly px1: number;
  private readonly ph: number;
  /** Offsets from the prototype's panel coordinates. */
  private readonly ox: number;
  private readonly oy: number;
  private state: NotchViewState | null = null;
  private t = 0;
  private want = false;
  private open = 0;
  private cast = 0;
  private wl = 0;
  private wr = 0;
  private heat = 0;
  private flash = 0;
  private glass = 0;
  private shake = 0;
  private burst = 0;
  private bombs: Particle[] = [];
  private ash: Particle[] = [];
  private plume: Particle[] = [];
  private drops: Particle[] = [];
  private embers: Particle[] = [];
  private steam: Particle[] = [];
  private sparks: Particle[] = [];
  private beads: { x: number; s: number }[] = [];
  private pops: { x: number; age: number }[] = [];
  private bubbles = new Map<string, { u: number; age: number }[]>();
  private flares = new Map<string, { k: number; t: number }>();
  private sliceFlares = new Map<string, { k: number; t: number }>();
  private strataFlash = new Map<string, number>();
  private seen = new Map<string, Seen>();
  private bannerKey: string | null = null;
  private bannerAt = 0;
  private tickerKey: string | null = null;
  private tickerAt = 0;
  private readonly ignite: NotchIgnite;
  private readonly reducedMotion: boolean;

  constructor(private readonly geometry: NotchGeometry, private readonly random: Random, options: { readonly reducedMotion?: boolean } = {}) {
    this.bounds = notchWindowSize(geometry);
    this.rhythm = new EruptionRhythm('smoulder', random, { jitter: 0.25 });
    this.cx = Math.round(this.bounds.width / 2);
    this.nx = this.cx - Math.round(geometry.notchWidth / 2);
    this.ne = this.nx + geometry.notchWidth;
    this.mb = geometry.notchHeight;
    this.lb = this.mb + LIP;
    this.px0 = this.cx - 220;
    this.px1 = this.cx + 220;
    this.ph = this.bounds.height;
    this.ox = this.cx - P_CX;
    this.oy = this.mb - P_MB;
    this.reducedMotion = options.reducedMotion ?? false;
    this.ignite = new NotchIgnite({ cx: this.cx, nx: this.nx, ne: this.ne, mb: this.mb, lb: this.lb, fall: FALL, real: geometry.real }, random, options.reducedMotion ?? false);
  }

  /** A reduced-motion flash of the run-start flare is on screen: the page keeps it a moment before it settles. */
  public get holding(): boolean {
    return this.ignite.holding;
  }

  /** Whether the panel is open or opening (for tests and the page's reduced-motion still). */
  public get expansion(): number {
    return this.open;
  }

  /** Advances one tick: reacts to what changed in the state, moves the expand animation and every particle. */
  public step(state: NotchViewState, expanded: boolean): void {
    this.t++;
    this.state = state;
    this.want = expanded;
    this.rhythm.setActivity(state.activity);
    const beat = this.rhythm.step();
    this.react(state);
    this.ignite.step(state, this.t);
    const n = state.runs.length;
    // The ears grow toward what they hold, 8 pt a tick (at once under reduced motion).
    const toward = (a: number, b: number): number => (this.reducedMotion ? b : a < b ? Math.min(b, a + 8) : Math.max(b, a - 8));
    this.wl = toward(this.wl, n > 0 ? 6 + Math.min(3, n) * 11 : 0);
    const label = this.earLabel(state);
    const word = this.ignite.earWidth() ?? (label === null ? null : textWidth(label.text, 'block', label.size));
    this.wr = toward(this.wr, word === null ? 0 : word + 10);
    this.open = expanded ? Math.min(1, this.open + 0.25) : Math.max(0, this.open - 0.34);
    this.cast = this.open >= 1 ? this.cast + 1 : 0;

    const mode = this.panelMode(state);
    const target = mode === 'offline' ? 0 : mode === 'run' ? Math.min(1, 0.7 + 0.1 * (n - 1)) : mode === 'after' ? (state.banner?.kind === 'forged' ? 0.2 : 0.05) : 0.26 + 0.05 * Math.sin(this.t / 9);
    this.heat += (target - this.heat) * 0.18;
    if (beat.burstStarted) {
      this.burst = 6;
      this.blast(this.cx + this.between(-60, 60), mode === 'run' ? 8 : 3, mode === 'run' ? 1.3 : 0.7);
    }
    if (this.random() < beat.rates.ember * 0.5) {
      this.blast(this.cx + this.between(-50, 50), 1, 0.6);
    }
    if (this.random() < beat.rates.smoke * 0.06) {
      this.ash.push(this.particle(this.between(this.nx + 6, this.ne - 6), this.lb + 1, this.between(-0.3, 0.3), this.between(0.15, 0.35), Math.round(this.between(16, 30))));
    }
    this.burst = Math.max(0, this.burst - 1);
    this.flash = Math.max(0, this.flash - 1);
    this.glass = Math.max(0, this.glass - 1);
    this.shake = Math.max(0, this.shake - 1);
    if (state.banner?.kind === 'cracked' && n === 0 && this.t % 3 === 0) {
      this.plume.push(this.particle(this.cx + this.between(-6, 6), this.lb + 1, this.between(-0.4, 0.4), this.between(0.2, 0.5), Math.round(this.between(20, 36))));
    }
    this.dripBeads(mode, n);
    this.moveParticles();
    if (this.open > 0) {
      this.panelParticles(state, mode);
    }
  }

  public frame(): NotchFrame {
    const b = new NotchFrameBuilder(this.bounds);
    const state = this.state;
    if (state === null) {
      return b.build();
    }
    if (this.open <= 0) {
      this.collapsed(new Painter(b), state);
    } else {
      this.panel(b, state);
    }
    return b.build();
  }

  /* ---------- what changed ---------- */

  private react(state: NotchViewState): void {
    const present = new Set<string>();
    state.runs.forEach((run, i) => {
      present.add(run.id);
      const now: Seen = {
        messages: run.messages,
        done: run.steps.filter(s => s.status === 'done' || s.status === 'reused').length,
        slicesDone: run.stack?.slices.filter(s => s.status === 'done' || s.status === 'reused').length ?? 0,
        commits: run.commits,
      };
      const before = this.seen.get(run.id);
      this.seen.set(run.id, now);
      if (before === undefined) {
        return;
      }
      if (now.messages > before.messages) {
        this.pops.push({ x: Math.round(this.between(this.nx + 8, this.ne - 8)), age: 0 });
        const list = this.bubbles.get(run.id) ?? [];
        list.push({ u: this.random(), age: 0 });
        this.bubbles.set(run.id, list);
        if (this.random() < 0.5) {
          this.ash.push(this.particle(this.between(this.nx + 6, this.ne - 6), this.lb + 1, this.between(-0.3, 0.3), this.between(0.15, 0.35), Math.round(this.between(16, 30))));
        }
      }
      if (now.done > before.done) {
        this.flash = 4;
        this.strataFlash.set(run.id, 6);
        this.blast(this.cx + this.between(-40, 40), 10, 1.4);
        for (const bead of this.beads) {
          this.release(bead);
        }
        const last = run.steps.reduce((k, s, j) => (s.status === 'done' || s.status === 'reused' ? j : k), -1);
        this.flares.set(run.id, { k: last, t: 0 });
      }
      if (now.slicesDone > before.slicesDone) {
        this.strataFlash.set(run.id, 4);
        this.blast(this.cx + this.between(-50, 50), 5, 1);
        this.sliceFlares.set(run.id, { k: now.slicesDone - 1, t: 0 });
      }
      if (now.commits > before.commits) {
        this.blast(this.between(this.nx + 16, this.ne - 16), 3, 0.8);
        const origin = this.sparkOrigin(state, i);
        for (let s = 0; s < 3; s++) {
          this.sparks.push(this.particle(origin[0], origin[1], this.between(-1.4, 1.4), -this.between(1.6, 2.4), 24));
        }
      }
    });
    for (const id of [...this.seen.keys()]) {
      if (!present.has(id)) {
        this.seen.delete(id);
        this.bubbles.delete(id);
        this.flares.delete(id);
        this.sliceFlares.delete(id);
        this.strataFlash.delete(id);
      }
    }
    const banner = state.banner;
    const bannerKey = banner === null ? null : `${banner.kind}:${banner.run.id}`;
    if (bannerKey !== this.bannerKey) {
      this.bannerKey = bannerKey;
      this.bannerAt = this.t;
      if (banner?.kind === 'forged') {
        this.glass = 60;
        this.heat = 1;
        for (let i = 0; i < 26; i++) {
          this.steam.push({ ...this.particle(this.between(90, 410) + this.ox, this.between(84, 96) + this.oy, this.between(-0.2, 0.2), -this.between(0.4, 1), Math.round(this.between(16, 28))), age: -Math.round(this.between(0, 14)) });
        }
      } else if (banner?.kind === 'cracked') {
        this.shake = 6;
      }
    }
    const ticker = state.ticker;
    const forge = ticker.kind === 'waiting' ? forgeLine(state) : null;
    const tickerKey = ticker.kind === 'message' ? `${ticker.runId}:${ticker.text}` : forge === null ? null : `forge:${forge.speaker}:${forge.text}`;
    if (tickerKey !== this.tickerKey) {
      this.tickerKey = tickerKey;
      // A message heard a while ago (the page just opened) shows cooled, not typed again.
      this.tickerAt = ticker.kind === 'message' ? this.t - Math.round(ticker.ageMs / (1000 / NOTCH_FPS)) : this.t;
    }
  }

  private panelMode(state: NotchViewState): PanelMode {
    if (!state.online) {
      return 'offline';
    }
    if (state.runs.length > 0) {
      return 'run';
    }
    return state.banner !== null ? 'after' : 'idle';
  }

  /** The right ear's word: +n for runs beyond 3, or the banner of a run that just ended. */
  private earLabel(state: NotchViewState): { readonly text: string; readonly size: number; readonly tone: NotchTone } | null {
    if (state.runs.length > 0) {
      return state.overflow > 0 ? { text: `+${state.overflow}`, size: 2, tone: this.t % 24 < 2 ? 'glow' : 'lava' } : null;
    }
    const banner = state.banner;
    if (banner === null || !state.online) {
      return null;
    }
    const age = this.t - this.bannerAt;
    const ok = banner.kind === 'forged';
    return { text: ok ? WORDS.bigOk : WORDS.bigBad, size: 2, tone: age < 6 && age % 2 === 1 ? 'glow' : ok ? 'obsidian' : 'fissure' };
  }

  /* ---------- particles ---------- */

  private particle(x: number, y: number, vx: number, vy: number, life: number): Particle {
    return { x, y, vx, vy, age: 0, life };
  }

  private between(a: number, b: number): number {
    return a + this.random() * (b - a);
  }

  private blast(x: number, n: number, power: number): void {
    for (let i = 0; i < n; i++) {
      this.bombs.push(this.particle(x + this.between(-2, 2), this.lb - 1, this.between(-1.6, 1.6), this.between(0.2, 1) * power, 18));
    }
  }

  private release(bead: { x: number; s: number }): void {
    this.drops.push(this.particle(bead.x, this.lb + 1, 0, 0.4, 19));
    bead.s = 0;
  }

  private dripBeads(mode: PanelMode, n: number): void {
    const xs = mode === 'run' ? (n <= 1 ? [this.cx + 18] : n === 2 ? [this.cx - 30, this.cx + 30] : [this.cx - 44, this.cx + 6, this.cx + 48]) : [this.cx + 18];
    while (this.beads.length < xs.length) {
      this.beads.push({ x: 0, s: this.random() * 2 });
    }
    this.beads.length = xs.length;
    const rate = mode === 'run' ? (0.09 + 0.03 * (n - 1)) * this.heat : mode === 'idle' ? 0.005 : 0;
    this.beads.forEach((bead, i) => {
      bead.x = xs[i] ?? bead.x;
      if (mode === 'offline' || mode === 'after') {
        return;
      }
      bead.s += rate;
      if (mode === 'idle' && bead.s > 2.2 && this.random() > 0.04) {
        bead.s = 2.2;
      }
      if (bead.s >= 3.4) {
        this.release(bead);
      }
    });
  }

  private moveParticles(): void {
    this.drops = this.drops.filter(d => {
      d.age++;
      d.vy += 0.22;
      d.y += d.vy;
      return d.age < 19 && d.y < this.lb + FALL;
    });
    this.bombs = this.bombs.filter(b => {
      b.age++;
      b.vy += 0.2;
      b.x += b.vx;
      b.y += b.vy;
      const landed = b.y >= this.lb + FALL;
      if ((b.age === 14 || landed) && this.random() < 0.5) {
        // Cools to a fleck of ash that drifts a few pt, still just under the lip.
        this.ash.push(this.particle(b.x, Math.min(b.y, this.lb + FALL - 4), this.between(-0.2, 0.2), this.between(0.05, 0.15), Math.round(this.between(10, 20))));
      }
      return b.age < 18 && !landed;
    });
    const drift = (list: Particle[]): Particle[] => list.filter(s => {
      s.age++;
      s.x += s.vx + this.between(-0.2, 0.2);
      s.y += s.vy;
      return s.age < s.life;
    });
    this.ash = drift(this.ash);
    this.plume = drift(this.plume);
    this.pops = this.pops.filter(p => ++p.age < 5);
    for (const [id, list] of this.bubbles) {
      this.bubbles.set(id, list.filter(b => ++b.age < 5));
    }
    for (const flare of [...this.flares.values(), ...this.sliceFlares.values()]) {
      flare.t++;
    }
    for (const [id, left] of this.strataFlash) {
      this.strataFlash.set(id, Math.max(0, left - 1));
    }
  }

  private panelParticles(state: NotchViewState, mode: PanelMode): void {
    if (mode === 'run') {
      const n = state.runs.length;
      state.runs.forEach((_, i) => {
        if (this.random() < (n === 1 ? 0.25 : 0.08)) {
          const at = this.coneBox(n, i);
          this.embers.push(this.particle(at.x + at.w / 2 + this.between(-at.w * 0.12, at.w * 0.12), at.y - 1, this.between(-0.3, 0.3), -this.between(0.6, 1.2), 14));
        }
      });
    }
    if (mode === 'idle' && this.t % 6 === 0) {
      this.steam.push({ ...this.particle(this.ox + this.between(30, 50), this.oy + 58, this.between(-0.1, 0.1), -this.between(0.25, 0.45), Math.round(this.between(18, 28))), life: -Math.round(this.between(18, 28)) });
    }
    if (mode === 'after' && state.banner?.kind === 'forged' && this.t % 3 === 0) {
      this.steam.push(this.particle(this.ox + this.between(20, 60), this.oy + 56, this.between(-0.15, 0.15), -this.between(0.3, 0.6), Math.round(this.between(10, 18))));
    }
    this.embers = this.embers.filter(e => {
      e.age++;
      e.x += e.vx;
      e.y += e.vy;
      return e.age < e.life;
    });
    this.steam = this.steam.filter(s => {
      s.age++;
      if (s.age < 0) {
        return true;
      }
      s.x += s.vx + this.between(-0.15, 0.15);
      s.y += s.vy;
      s.vy *= 0.97;
      return s.age < Math.abs(s.life) && s.y > this.mb + 2;
    });
    this.sparks = this.sparks.filter(s => {
      s.age++;
      s.vy += 0.38;
      s.x += s.vx;
      s.y += s.vy;
      return s.age < s.life;
    });
  }

  /* ---------- collapsed ---------- */

  private collapsed(p: Painter, state: NotchViewState): void {
    const dx = this.shake > 0 ? (this.shake % 2 === 1 ? 1 : -1) : this.ignite.shakeX();
    this.shape(p, this.nx - this.wl, this.ne + this.wr, this.lb);
    this.camera(p);
    this.ignite.drawWings(p, dx);
    const flare = this.ignite.lip();
    const mode = this.panelMode(state);
    const lb = this.lb;
    const grey = mode === 'offline' || (mode === 'after' && state.banner?.kind === 'cracked');
    const glass = this.glass > 0 || (mode === 'after' && state.banner?.kind === 'forged');
    for (let x = this.nx + 6; x <= this.ne - 6; x++) {
      const nz = noise(x, 0, this.t);
      if (grey) {
        p.px(x + dx, lb - 1, (x * 7) % 5 !== 0 ? 'rock-shadow' : 'rock-dark');
        p.px(x + dx, lb - 2, (x * 13) % 7 !== 0 ? 'pit' : 'rock-deep');
        continue;
      }
      if (glass) {
        const sweep = x - (this.nx + 6) - (60 - this.glass) * 5;
        p.px(x + dx, lb - 1, Math.abs(sweep) < 3 ? 'glass' : x % 6 !== 0 ? 'obsidian-dark' : 'obsidian');
        p.px(x + dx, lb - 2, Math.abs(sweep) < 2 ? 'obsidian' : 'obsidian-deep');
        if (this.glass > 40) {
          p.px(x + dx, lb - 3, ramp(((this.glass - 40) / 20) * nz));
        }
        continue;
      }
      const crust = ((x - Math.floor(this.t * 0.35)) % 23 + 23) % 23 < 6 || ((x + Math.floor(this.t * 0.22)) % 37 + 37) % 37 < 4;
      const hot = (this.heat + (this.flash > 0 ? 0.5 : 0) + (this.burst > 0 ? 0.2 : 0)) * (0.55 + 0.5 * nz) + flare.boost * (0.6 + 0.4 * nz);
      // Banked or dormant, the lip still shows a faint glowing crust, so the notch reads as alive.
      const v = (mode === 'idle' ? Math.max(hot, 0.3 + 0.22 * nz + 0.05 * Math.sin(this.t / 9)) : hot) * (1 - flare.dark);
      [1, 0.85, 0.62, 0.38, 0.18].forEach((k, j) => {
        let c = ramp(v * k);
        if (crust && j < 2 && v < 1.1) {
          c = j === 0 ? 'crust' : 'crust-deep';
        }
        p.px(x + dx, lb - 1 - j, c);
      });
    }
    if (mode === 'after' && state.banner?.kind === 'cracked') {
      let y = lb - 1;
      for (let k = -22; k <= 22; k++) {
        if (k % 3 === 0) {
          y = lb - 1 - ((k * 7 + 40) % 3);
        }
        p.px(this.cx + k + dx, y, 'fissure');
        p.px(this.cx + k + dx, y - 1, 'fissure-dark');
      }
    }
    if (mode === 'run') {
      this.strata(p, state, dx);
    }
    for (const pop of this.pops) {
      if (pop.age < 3) {
        p.px(pop.x + dx, lb - 3, 'glow');
        p.px(pop.x + dx, lb - 4, 'lava');
      } else {
        p.px(pop.x - 1 + dx, lb - 4, 'ember');
        p.px(pop.x + 1 + dx, lb - 4, 'ember');
      }
    }
    if (mode !== 'offline' && mode !== 'after') {
      for (const bead of this.beads) {
        const idle = mode === 'idle';
        const col: NotchTone = idle ? 'magma' : 'lava';
        const low: NotchTone = idle ? 'char' : 'ember';
        const bx = bead.x + dx;
        if (bead.s >= 0.5) {
          p.rect(bx, lb, 2, 1, col);
        }
        if (bead.s >= 1.5) {
          p.rect(bx - 1, lb, 4, 1, col);
          p.rect(bx, lb + 1, 2, 1, low);
        }
        if (bead.s >= 2.5) {
          p.rect(bx, lb + 2, 2, 1, low);
          p.px(bx, lb + 3, 'magma');
        }
      }
    }
    for (const d of this.drops) {
      const a = d.age;
      const c: NotchTone = a < 3 ? 'glow' : a < 7 ? 'lava' : a < 11 ? 'ember' : a < 15 ? 'magma' : 'crust';
      p.rect(d.x + dx, d.y, 2, 1, c);
      p.px(d.x + dx, d.y - 1, a < 7 ? 'ember' : 'char');
    }
    this.drawBombsAndAsh(p, dx);
    this.ignite.drawParticles(p);
    const label = this.earLabel(state);
    if (this.ignite.earWidth() !== null) {
      if (this.wr > 10) {
        this.ignite.drawEar(p, this.ne + 5, Math.round((this.mb - 10) / 2));
      }
    } else if (label !== null && this.wr > 10) {
      const h = 5 * label.size;
      p.block(label.text, this.ne + 5, Math.round((this.mb - h) / 2), label.tone, label.size);
    }
  }

  private drawBombsAndAsh(p: Painter, dx: number): void {
    for (const b of this.bombs) {
      const a = b.age;
      const c: NotchTone = a < 4 ? 'glow' : a < 9 ? 'lava' : a < 14 ? 'ember' : 'magma';
      p.px(b.x + dx, b.y, c);
      if (a < 10) {
        p.px(b.x - b.vx * 0.6 + dx, b.y - b.vy * 0.6, 'magma');
      }
    }
    for (const s of [...this.ash, ...this.plume]) {
      const f = s.age / s.life;
      const c = ASH[f < 0.3 ? 0 : f < 0.65 ? 1 : 2] ?? 'ash';
      p.px(s.x, s.y, c);
      if (f < 0.5) {
        p.px(s.x + 1, s.y, c);
      }
    }
  }

  /** One rock-strata column per run in the fire, one layer per step, laid bottom up. */
  private strata(p: Painter, state: NotchViewState, dx: number): void {
    if (this.wl < 10) {
      return;
    }
    const x0 = this.nx - this.wl + 6;
    const t = this.t;
    state.runs.slice(0, 3).forEach((run, i) => {
      const x = x0 + i * 11;
      const n = run.steps.length;
      const pitch = n === 0 ? 4 : Math.max(2, Math.min(4, Math.floor((this.lb - 8) / n)));
      const flash = this.strataFlash.get(run.id) ?? 0;
      const layerAt = (k: number, pitchOf: number) => (top: NotchTone, body: NotchTone, low: NotchTone): void => {
        const y = this.lb - 5 - k * pitchOf;
        const sh = ((k * 5 + i) % 3) - 1;
        if (pitchOf >= 3) {
          p.rect(x + 1 + Math.max(0, sh) + dx, y, 8 - Math.abs(sh), 1, top);
        }
        p.rect(x + dx, y + 1, 9, 1, body);
        p.rect(x + (sh < 0 ? 1 : 0) + dx, y + 2, 9 - (sh !== 0 ? 1 : 0), 1, low);
      };
      // A run that just went into the fire: its column flashes up layer by layer.
      const igniting = this.ignite.column(run.id, n);
      if (igniting !== null && (igniting.flash || igniting.count === 0)) {
        for (let k = 0; k < igniting.count; k++) {
          layerAt(k, n === 0 ? 4 : pitch)('glow', 'lava', 'ember');
        }
        return;
      }
      run.steps.forEach((step, k) => {
        if (igniting !== null && k >= igniting.count) {
          return;
        }
        const y = this.lb - 5 - k * pitch;
        const layer = layerAt(k, pitch);
        switch (step.status) {
          case 'pending':
            p.px(x + dx, y + 2, 'rock-shadow');
            p.px(x + 8 + dx, y + 2, 'rock-shadow');
            p.rect(x + 2 + dx, y + 2, 5, 1, 'pit');
            return;
          case 'skipped':
            return;
          case 'done': {
            const lit = k === run.current - 1 && flash > 0;
            layer(lit ? 'glow' : 'obsidian', lit ? 'lava' : 'obsidian-dark', lit ? 'ember' : 'obsidian-deep');
            if (!lit && (t + k * 7 + i * 3) % 30 < 2) {
              p.px(x + 2 + ((t >> 1) % 6) + dx, y, 'glass');
            }
            return;
          }
          case 'reused':
            layer('basalt-hi', 'basalt', 'basalt-dark');
            p.px(x + 3 + dx, y + 1, 'basalt-dark');
            p.px(x + 6 + dx, y + 1, 'basalt-dark');
            return;
          case 'failed':
            layer('fissure', 'fissure-dark', 'scar');
            return;
          case 'running': {
            layer('crust', 'crust-deep', 'char');
            const share = run.stack === null ? 0.5 : run.stack.slices.filter(s => s.status === 'done' || s.status === 'reused').length / Math.max(1, run.stack.slices.length);
            const fw = Math.max(1, Math.round(9 * Math.max(0.15, share)));
            for (let q = 0; q < fw; q++) {
              p.px(x + q + dx, y + 1, ramp(0.7 + 0.3 * Math.sin(q * 1.7 + t * 0.9)));
              p.px(x + q + dx, y + 2, 'magma');
              if (q > 0 && q < 8 && (q + t) % 3 !== 0 && pitch >= 3) {
                p.px(x + q + dx, y, 'ember');
              }
            }
            p.px(x + fw - 1 + dx, y + 1, 'glow');
            p.px(x + 3 + ((t >> 2) % 3) + dx, y - 2 - ((t >> 1) % 4), ASH[(t >> 1) % 4 > 1 ? 2 : 1] ?? 'ash');
            return;
          }
        }
      });
    });
  }

  /** The black notch shape (the notch plus its lava lip and ears) with stepped bottom corners and flared top corners. */
  private shape(p: Painter, x0: number, x1: number, h: number): void {
    for (let y = 0; y < h; y++) {
      const inset = CORNER[h - 1 - y] ?? 0;
      p.rect(x0 + inset, y, x1 - x0 - 2 * inset, 1, 'void');
    }
    p.rect(x0 - 2, 0, 2, 1, 'void');
    p.px(x0 - 1, 1, 'void');
    p.rect(x1, 0, 2, 1, 'void');
    p.px(x1, 1, 'void');
  }

  /** The camera of a faked notch; a real notch hides its own. */
  private camera(p: Painter): void {
    if (this.geometry.real) {
      return;
    }
    const cx = this.cx;
    const y = Math.max(2, Math.round(this.mb / 2) - 8);
    p.rect(cx - 2, y + 1, 5, 5, 'camera');
    p.rect(cx - 1, y, 3, 7, 'camera');
    p.rect(cx - 3, y + 2, 7, 3, 'camera');
    p.px(cx, y + 2, 'lens');
  }

  /* ---------- the panel ---------- */

  private panel(b: NotchFrameBuilder, state: NotchViewState): void {
    const p = new Painter(b);
    const e = 1 - (1 - this.open) * (1 - this.open);
    const x0 = Math.round(this.nx - this.wl + (this.px0 - (this.nx - this.wl)) * e);
    const x1 = Math.round(this.ne + this.wr + (this.px1 - (this.ne + this.wr)) * e);
    const h = Math.round(this.lb + (this.ph - this.lb) * e);
    this.panelShape(p, x0, x1, h, Math.round(6 + 10 * e));
    b.clip({ x: x0, y: 0, w: x1 - x0, h });
    const t = this.t;
    if (this.open < 1) {
      if (this.want) {
        // The blast: a column of lava out of the notch and a spray of bombs.
        for (let y = this.lb; y < h - 1; y++) {
          const w = 2 + Math.round((y - this.lb) / 14);
          for (let x = -w; x <= w; x++) {
            p.px(this.cx + x, y, ramp(0.75 + 0.3 * Math.sin(y * 0.6 - t * 2 + x) - (Math.abs(x) / (w + 1)) * 0.4) ?? 'magma');
          }
        }
        for (let i = 0; i < 18; i++) {
          const a = (i / 18) * Math.PI;
          const sp = 1.2 + ((i * 7) % 5) * 0.35;
          const tt = this.open * 10 + (i % 3);
          const bx = this.cx + Math.cos(a) * sp * tt * 4;
          const by = this.lb + Math.sin(a) * sp * tt * 2.2 + tt * tt * 0.25;
          if (by < h - 1) {
            p.px(bx, by, i % 3 !== 0 ? 'lava' : 'glow');
            p.px(bx - Math.cos(a), by - 1, 'ember');
          }
        }
      }
    } else if (this.cast < 5) {
      // The flood: lava fills the panel from the notch down.
      const front = Math.round(this.lb + ((this.cast + 1) / 5) * (this.ph - this.lb));
      for (let y = this.lb; y < Math.min(this.ph, front + 1); y++) {
        for (let x = x0; x < x1; x++) {
          const d = (front - y) / (front - this.lb + 1);
          let c = ramp(y === front ? 1 : 0.95 - d * 0.45 + 0.15 * noise(x, y, t)) ?? 'magma';
          if (y < front - 4 && (x * 3 + y * 5 + t) % 41 === 0) {
            c = 'crust';
          }
          p.px(x, y, c);
        }
      }
      for (let i = 0; i < 10; i++) {
        p.px(x0 + ((i * 41 + t * 7) % (x1 - x0)), front - 2 - ((t + i * 5) % 10), 'glow');
      }
    } else {
      // Set: the content, glowing as it cools over 9 ticks.
      b.heat = Math.max(0, 1 - (this.cast - 5) / 9);
      this.content(new Painter(b, this.ox + this.ignite.shakeX(), this.oy), state);
      if (b.heat > 0.15) {
        for (let i = 0; i < 12; i++) {
          if ((i + this.cast) % 3 === 0) {
            p.px(x0 + 8 + ((i * 37 + this.cast * 11) % (x1 - x0 - 16)), this.mb + 6 + ((i * 23 + this.cast * 5) % (this.ph - this.mb - 12)), b.heat > 0.5 ? 'glow' : 'lava');
          }
        }
      }
      b.heat = 0;
    }
    b.clip(null);
    this.camera(p);
  }

  /** The panel: black with rounded bottom corners and flared top corners. */
  private panelShape(p: Painter, x0: number, x1: number, h: number, r: number): void {
    for (let y = 0; y < h; y++) {
      const i = h - 1 - y;
      let cut = 0;
      if (i < r) {
        const dy = r - i - 0.5;
        cut = Math.round(r - Math.sqrt(Math.max(0, r * r - dy * dy)));
      }
      p.rect(x0 + cut, y, x1 - x0 - 2 * cut, 1, 'void');
    }
    p.rect(x0 - 2, 0, 2, 1, 'void');
    p.px(x0 - 1, 1, 'void');
    p.rect(x1, 0, 2, 1, 'void');
    p.px(x1, 1, 'void');
  }

  private content(p: Painter, state: NotchViewState): void {
    const mode = this.panelMode(state);
    this.header(p, state, mode);
    if (mode === 'offline') {
      this.coldPanel(p);
    } else if (mode === 'idle') {
      this.idlePanel(p, state);
    } else if (mode === 'after' && state.banner !== null) {
      this.single(p, state.banner.run, true, state);
    } else if (state.runs.length === 1 && state.runs[0] !== undefined) {
      this.single(p, state.runs[0], false, state);
    } else {
      this.multi(p, state);
    }
    // Panel particles live in frame coordinates.
    const abs = new Painter(p.b);
    for (const e of this.embers) {
      abs.px(e.x, e.y, e.age < 3 ? 'glow' : e.age < 6 ? 'lava' : e.age < 9 ? 'ember' : e.age < 12 ? 'ash' : 'ash-mid');
    }
    for (const s of this.steam) {
      if (s.age < 0) {
        continue;
      }
      const f = s.age / Math.abs(s.life);
      abs.px(s.x, s.y, s.life < 0 ? (f < 0.5 ? 'ash-mid' : 'ash-dark') : f < 0.35 ? 'glass' : f < 0.7 ? 'obsidian' : 'obsidian-dark');
    }
    for (const s of this.sparks) {
      abs.px(s.x, s.y, s.age < 6 ? 'glow' : s.age < 14 ? 'lava' : 'ember');
    }
  }

  /** LIMNOS and the status word left of the notch, the shards and today's ash pile right of it: a real notch hides what is under it. */
  private header(p: Painter, state: NotchViewState, mode: PanelMode): void {
    const left = this.px0 + 12 - this.ox;
    const leftEnd = this.nx - 4 - this.ox;
    const top = -this.oy;
    mark(p, left, top + 10, mode === 'offline' ? 'offline' : mode === 'idle' ? 'idle' : 'hot', this.t);
    p.block('LIMNOS', left + 12, top + 7, 'ink-title', 2);
    let word: string;
    let tone: NotchTone;
    if (mode === 'offline') {
      [word, tone] = [WORDS.off, 'ink-dim'];
    } else if (mode === 'idle') {
      [word, tone] = state.activity === 'dormant' ? [WORDS.dormant, 'ink-dim'] : [WORDS.smoulder, 'magma'];
    } else if (mode === 'after') {
      [word, tone] = state.banner?.kind === 'forged' ? [WORDS.ok, 'obsidian'] : [WORDS.bad, 'fissure'];
    } else {
      [word, tone] = [WORDS.count(state.runs.length + state.overflow), 'lava'];
    }
    p.mono(fitText(word, leftEnd - left - 12, 8), left + 12, top + 22, tone, 8, { bold: true });
    if (mode === 'offline') {
      return;
    }
    let x = this.ne + 10 - this.ox;
    if (mode !== 'idle' && state.recent.length > 0) {
      x += rack(p, x, top + 8, state.recent.map(r => ({ ok: r.ok, hotAge: Math.round(r.agoMs / (1000 / NOTCH_FPS)) }))) + 8;
    }
    ashPile(p, x, top + 12, state.todayCostUsd, this.t);
    x += 26;
    p.mono(usd(state.todayCostUsd), x, top + 9, 'lava', 9, { bold: true });
    p.mono('today', x, top + 21, 'ink-dim', 8);
  }

  /** The width of one run's column side by side, leaving the right strip for +n when runs overflow. */
  private columnWidth(n: number): number {
    const strip = (this.state?.overflow ?? 0) > 0 ? OVERFLOW_STRIP : 0;
    return (412 - strip - 6 * (n - 1)) / n;
  }

  private coneBox(n: number, i: number): { readonly x: number; readonly y: number; readonly w: number; readonly h: number } {
    if (n <= 1) {
      return { x: 12 + this.ox, y: 54 + this.oy, w: 54, h: 40 };
    }
    const cw = this.columnWidth(n);
    return { x: Math.round(6 + i * (cw + 6)) + 4 + this.ox, y: 50 + this.oy, w: 30, h: 24 };
  }

  /** Where a commit's sparks fly from: the running vent, in frame coordinates. */
  private sparkOrigin(state: NotchViewState, i: number): readonly [number, number] {
    const n = state.runs.length;
    const run = state.runs[i];
    if (run === undefined || run.steps.length === 0) {
      const box = this.coneBox(n, i);
      return [box.x + box.w / 2, box.y];
    }
    const k = Math.min(run.current, run.steps.length - 1);
    if (n <= 1) {
      const cw = Math.min(54, Math.floor((334 - 4 * (run.steps.length - 1)) / run.steps.length));
      return [84 + k * (cw + 4) + cw / 2 + this.ox, 76 + this.oy];
    }
    const width = this.columnWidth(n);
    const x0 = Math.round(6 + i * (width + 6));
    const cv = Math.min(18, Math.floor((width - 8 - 2 * (run.steps.length - 1)) / run.steps.length));
    return [x0 + 4 + k * (cv + 2) + cv / 2 + this.ox, 86 + this.oy];
  }

  /** One run, big: the cone, its vents along a lava channel, the tubes, the ticker; or its FORGED / CRACKED finale. */
  private single(p: Painter, run: NotchRun, finale: boolean, state: NotchViewState): void {
    const t = this.t;
    const ok = finale && run.status === 'succeeded';
    const cracked = finale && !ok;
    const coneState = ok ? 'forged' : cracked ? 'cracked' : 'run';
    const box: Box = { x: 12, y: 54, w: 54, h: 40 };
    const flaring = finale ? null : this.ignite.cone(run.id, run.steps.length);
    const marks = this.flaringCone(p, run.id, flaring, box, ok ? 0.9 : cracked ? 0.55 : Math.max(0.08, run.progress), coneState);
    if (!finale) {
      this.ignite.drawPanel(p, run.id, box, P_MB + 3);
    }
    const counted = run.steps.filter(s => s.status !== 'skipped').length;
    const done = run.steps.filter(s => s.status === 'done' || s.status === 'reused').length;
    if (counted > 0) {
      p.mono(WORDS.progress(done, counted), 39, 101, 'ink-dim', 8, { align: 'center' });
    }
    const n = run.steps.length;
    const mx = 84;
    if (n > 0) {
      const gap = 4;
      const cw = Math.min(54, Math.floor((334 - gap * (n - 1)) / n));
      const curX = mx + Math.min(run.current, n - 1) * (cw + gap) + cw / 2;
      if (coneState === 'run' && (flaring === null || flaring.rise >= 1)) {
        for (let y = marks.spoutY + 1; y <= 96; y++) {
          p.px(marks.spoutX, y, (y + t) % 3 !== 0 ? 'lava' : 'ember');
        }
      }
      if (flaring === null || !flaring.hidden) {
        this.channel(p, marks.spoutX, 418, 96, curX, coneState === 'run', ok);
      }
      run.steps.forEach((step, k) => {
        if (flaring !== null && k >= flaring.vents) {
          return;
        }
        const x = mx + k * (cw + gap);
        vent(p, x, 78, cw, 15, step.status, k, t, this.flareOf(this.flares, run.id, k), 2);
        const tone = statusTone(step.status);
        p.mono(fitText(step.label, cw + gap, 8), x + cw / 2, 100, tone, 8, { bold: step.status === 'running', align: 'center' });
      });
    }
    const fullName = fitText(runName(run), 200, 12);
    const typed = finale ? null : this.ignite.name(run.id, fullName);
    p.mono(typed?.text ?? fullName, mx, 40, typed?.tone ?? 'ink', 12, { bold: true });
    if (typed === null || typed.rest) {
      if (run.doc !== null) {
        p.mono(fitText(run.pipeline, 200, 8), mx, 53, 'ash', 8);
      }
      this.meta(p, run, mx, 64, 9, 250);
      this.stamps(p, run, 418, 46);
    }
    if (run.stack !== null) {
      let x = mx;
      x += p.mono(WORDS.slices, x, 114, 'ink-dim', 8) + 6;
      run.stack.slices.forEach((slice, j) => {
        if (x > 400) {
          return;
        }
        tube(p, x, 115, 22, 7, slice.status, t, this.flareOf(this.sliceFlares, run.id, j));
        x += 26;
        x += p.mono(fitText(slice.label, 418 - x, 8), x, 114, statusTone(slice.status), 8, { bold: slice.status === 'running' }) + 10;
      });
    }
    if (finale && state.banner !== null) {
      this.finale(p, run, state.banner.failedAt);
    } else if (!this.ignitedRow(p)) {
      this.ticker(p, state, 12, 138, 406, null);
    }
  }

  /** A cone, or a flaring run's cone rising out of its crack (hidden below it before the rise). */
  private flaringCone(p: Painter, runId: string, flaring: ReturnType<NotchIgnite['cone']>, box: Box, level: number, state: 'run' | 'forged' | 'cracked'): ReturnType<typeof cone> {
    if (flaring === null) {
      return cone(p, box.x, box.y, box.w, box.h, level, state, this.t, this.bubblesOf(runId));
    }
    p.b.clip({ x: this.px0, y: 0, w: this.px1 - this.px0, h: box.y + box.h + p.oy });
    const marks = cone(p, box.x, box.y + Math.round((1 - flaring.rise) * box.h), box.w, box.h, flaring.level, 'run', this.t);
    p.b.clip({ x: this.px0, y: 0, w: this.px1 - this.px0, h: this.ph });
    return marks;
  }

  /** The ticker row as an IGNITED banner while a run-start flare plays, like the FORGED finale row; false when none plays. */
  private ignitedRow(p: Painter): boolean {
    const banner = this.ignite.banner();
    if (banner === null) {
      return false;
    }
    const { event, age } = banner;
    p.rect(12, 138, 406, 22, 'slot');
    let x = 20;
    x += p.block(WORDS.ignited, x, 142, age < 6 && this.t % 2 === 1 ? 'glow' : 'lava', 3) + 12;
    const name = fitText(runName(event), 418 - x - 8 - (event.doc === null ? 0 : 70), 12);
    x += p.mono(name, x, 143, age < 8 ? 'glow' : age < 20 ? 'lava' : 'ink', 12, { bold: true }) + 8;
    if (event.doc !== null) {
      p.mono(fitText(`· ${event.pipeline}`, 418 - x - 6, 9), x, 146, 'ash', 9);
    }
    return true;
  }

  private finale(p: Painter, run: NotchRun, failedAt: string | null): void {
    const ok = run.status === 'succeeded';
    const age = this.t - this.bannerAt;
    p.rect(12, 138, 406, 22, 'slot');
    let x = 20;
    if (ok) {
      shard(p, x + 2, 141, true, age < 6 ? 'glow' : null, 16);
      shard(p, x + 6, 145, true, null, 12);
    } else {
      for (let i = 0; i < 14; i++) {
        const xx = x + 4 + Math.round(Math.sin(i * 0.9) * 1.5);
        p.px(xx, 143 + i, 'fissure');
        p.px(xx + 1, 143 + i, 'fissure-dark');
      }
      for (let i = 0; i < 6; i++) {
        const k = (age + i * 3) % 18;
        p.px(x + 5 + Math.sin(k * 0.5 + i) * 2, 152 - k, ASH[k < 6 ? 0 : k < 12 ? 1 : 2] ?? 'ash');
      }
    }
    x += 14;
    const word = ok ? WORDS.bigOk : WORDS.bigBad;
    const tone: NotchTone = ok ? (age % 14 < 2 ? 'glass' : 'obsidian') : age < 8 && age % 2 === 1 ? 'glow' : 'fissure';
    x += p.block(word, x, 142, tone, 3) + 12;
    if (ok) {
      x += p.mono(duration(run.elapsedMs), x, 145, 'ink-soft', 9) + 8;
      x += p.mono(usd(run.costUsd), x, 145, 'lava', 9, { bold: true }) + 8;
      bomb(p, x, 148);
      x += 10;
      x += p.mono(`${run.commits} commits`, x, 145, 'obsidian', 9, { bold: true }) + 6;
      if (run.sha !== null) {
        p.mono(run.sha, x, 145, 'ink-dim', 9);
      }
      return;
    }
    if (failedAt !== null) {
      x += p.mono(`at ${failedAt}`, x, 145, 'fissure', 9, { bold: true }) + 8;
    }
    this.typed(p, fitText(run.error ?? '', 418 - x - 6, 9), x, 145, 9, this.bannerAt, 0.4);
  }

  /** The runs in the fire beyond the 3 shown: a hot +n with smaller cones queued under it. */
  private overflowStrip(p: Painter, overflow: number, x: number): void {
    for (let y = 48; y < 128; y += 3) {
      p.px(x, y, 'rock-shadow');
    }
    const cx = x + Math.round(OVERFLOW_STRIP / 2) + 2;
    const text = `+${overflow}`;
    const glow = this.t % 24 < 2;
    p.block(text, cx - Math.round(textWidth(text, 'block', 3) / 2), 52, glow ? 'glow' : 'lava', 3);
    p.mono('more', cx, 72, 'ink-soft', 8, { align: 'center' });
    p.mono('erupting', cx, 82, 'ink-dim', 8, { align: 'center' });
    for (let k = 0; k < Math.min(3, overflow); k++) {
      const by = 100 + k * 9;
      p.rect(cx - 5 + k, by + 4, 10 - 2 * k, 2, 'rock');
      p.rect(cx - 3 + k, by + 2, 6 - 2 * k, 2, 'rock-mid');
      p.px(cx, by + 1, this.t % 8 < 4 ? 'ember' : 'magma');
    }
  }

  /** Up to three runs side by side. */
  private multi(p: Painter, state: NotchViewState): void {
    const t = this.t;
    const runs = state.runs.slice(0, 3);
    const n = runs.length;
    const width = this.columnWidth(n);
    if (state.overflow > 0) {
      this.overflowStrip(p, state.overflow, 418 - OVERFLOW_STRIP);
    }
    runs.forEach((run, i) => {
      const x0 = Math.round(6 + i * (width + 6));
      if (i > 0) {
        for (let y = 48; y < 128; y += 3) {
          p.px(x0 - 4, y, 'rock-shadow');
        }
      }
      const box: Box = { x: x0 + 4, y: 50, w: 30, h: 24 };
      const flaring = this.ignite.cone(run.id, run.steps.length);
      this.flaringCone(p, run.id, flaring, box, Math.max(0.08, run.progress), 'run');
      this.ignite.drawPanel(p, run.id, box, P_MB + 3);
      const tx = x0 + 40;
      const tw = width - 42;
      const fullName = fitText(runName(run), tw, 10);
      const typed = this.ignite.name(run.id, fullName);
      p.mono(typed?.text ?? fullName, tx, 44, typed?.tone ?? 'ink', 10, { bold: true });
      if (typed !== null && !typed.rest) {
        return;
      }
      if (run.doc !== null) {
        p.mono(fitText(run.pipeline, tw, 8), tx, 55, 'ash', 8);
      }
      this.meta(p, run, tx, 64, 8, tw);
      let sx = tx;
      if (run.mode !== null) {
        sx += this.stamp(p, run.mode === 'patch' ? WORDS.patch : WORDS.reforge, sx, 74, run.mode === 'patch' ? 'lava' : 'ink-soft') + 4;
      }
      if (run.warnings > 0) {
        this.warn(p, sx, 74, run.warnings);
      }
      const steps = run.steps.length;
      if (steps > 0) {
        const cv = Math.min(18, Math.floor((width - 8 - 2 * (steps - 1)) / steps));
        run.steps.forEach((step, k) => {
          if (flaring === null || k < flaring.vents) {
            vent(p, x0 + 4 + k * (cv + 2), 88, cv, 11, step.status, k, t, this.flareOf(this.flares, run.id, k), 1);
          }
        });
        const on = run.steps[Math.min(run.current, steps - 1)]?.label ?? '';
        const slice = run.stack?.slices[run.stack.current]?.label;
        const label = slice === undefined ? on : `${on} · ${slice}`;
        const counted = run.steps.filter(s => s.status !== 'skipped').length;
        p.mono(fitText(label, width - 34, 8), x0 + 4, 103, 'lava', 8, { bold: true });
        p.mono(`${Math.min(run.current, counted)}/${counted}`, x0 + width - 4, 103, 'ink-dim', 8, { align: 'right' });
      }
      if (run.stack !== null) {
        const slices = run.stack.slices;
        const room = Math.max(1, Math.floor((width - 60) / 14));
        slices.slice(0, room).forEach((slice, j) => tube(p, x0 + 4 + j * 14, 116, 12, 5, slice.status, t, this.flareOf(this.sliceFlares, run.id, j)));
        const doneSlices = slices.filter(s => s.status === 'done' || s.status === 'reused').length;
        p.mono(`${doneSlices}/${slices.length} ${WORDS.slices}`, x0 + 8 + Math.min(room, slices.length) * 14, 114, 'ink-dim', 8);
      }
    });
    const ticker = state.ticker;
    const speaker = ticker.kind === 'message' ? runName(ticker) : ticker.kind === 'waiting' ? forgeLine(state)?.speaker ?? null : null;
    if (!this.ignitedRow(p)) {
      this.ticker(p, state, 12, 138, 406, speaker === null ? null : `${fitText(speaker, 90, 9)} ▸`);
    }
  }

  private idlePanel(p: Painter, state: NotchViewState): void {
    const dormant = state.activity === 'dormant';
    cone(p, 12, 54, 54, 40, 0.16, dormant ? 'cold' : 'banked', this.t);
    const big = dormant ? WORDS.dormantBig : WORDS.idleBig;
    const w = p.block(big, 84, 46, dormant ? 'ink-dim' : 'magma', 2);
    p.mono(dormant ? WORDS.dormantSub : WORDS.idleSub, 84 + w + 10, 47, 'ink-dim', 9);
    const list = state.recent.slice(0, 4);
    if (list.length > 0) {
      p.mono(WORDS.rack, 84, 63, 'ink-dim', 8);
    }
    list.forEach((run, i) => {
      const y = 76 + i * 15;
      slab(p, 84, y + 2, run.ok, Math.round(run.agoMs / (1000 / NOTCH_FPS)));
      p.mono(fitText(runName(run), 90, 9), 118, y, 'ink', 9, { bold: true });
      p.mono(run.ok ? WORDS.ok : WORDS.bad, 214, y, run.ok ? 'obsidian' : 'fissure', 9, { bold: true });
      p.mono(duration(run.durationMs), 262, y, 'ink-dim', 9);
      p.mono(ago(run.agoMs), 318, y, 'ink-dim', 9);
      p.mono(usd(run.costUsd), 418, y, 'lava', 9, { bold: true, align: 'right' });
    });
    this.slot(p, 12, 138, 406);
    p.mono(WORDS.idleTick, 20, 142, 'ink-dim', 9);
  }

  private coldPanel(p: Painter): void {
    cone(p, 12, 54, 54, 40, 0.3, 'cold', this.t);
    p.block(WORDS.coldBig, 84, 46, 'ink-soft', 2);
    p.mono(WORDS.cold0, 84, 64, 'ink-soft', 10, { bold: true });
    p.mono(WORDS.cold1, 84, 80, 'ink-dim', 9);
    p.mono(WORDS.cold2, 84, 93, 'ink-dim', 9);
    p.rect(12, 138, 406, 18, 'slot');
    for (let x = 14; x < 416; x += 3) {
      p.px(x, 154, (x * 7) % 5 !== 0 ? 'rock-shadow' : 'rock-dark');
    }
  }

  /* ---------- panel parts ---------- */

  private bubblesOf(runId: string): readonly Bubble[] {
    return this.bubbles.get(runId) ?? [];
  }

  private flareOf(flares: Map<string, { k: number; t: number }>, runId: string, k: number): number | null {
    const flare = flares.get(runId);
    return flare !== undefined && flare.k === k ? flare.t : null;
  }

  /** Time, cost, commits and the newest short SHA. */
  private meta(p: Painter, run: NotchRun, x: number, y: number, size: number, maxWidth: number): void {
    let cx = x;
    cx += p.mono(duration(run.elapsedMs), cx, y, 'ink-soft', size) + 6;
    cx += p.mono(usd(run.costUsd), cx, y, 'lava', size, { bold: true }) + 8;
    if (cx < x + maxWidth - 20) {
      bomb(p, cx, y + Math.round(size / 2 - 2));
      cx += 10;
      cx += p.mono(String(run.commits), cx, y, 'obsidian', size, { bold: true }) + 4;
      if (run.sha !== null && size > 8 && cx < x + maxWidth - 40) {
        p.mono(run.sha, cx, y, 'ink-dim', size);
      }
    }
  }

  /** The PATCH / REFORGE stamp and the warning count, right aligned at `right`. */
  private stamps(p: Painter, run: NotchRun, right: number, y: number): void {
    let x = right;
    if (run.warnings > 0) {
      x -= 10 + textWidth(String(run.warnings), 'mono', 8);
      this.warn(p, x, y, run.warnings);
      x -= 5;
    }
    if (run.mode !== null) {
      const word = run.mode === 'patch' ? WORDS.patch : WORDS.reforge;
      x -= textWidth(word, 'block', 1) + 4;
      this.stamp(p, word, x, y, run.mode === 'patch' ? 'lava' : 'ink-soft');
    }
  }

  private stamp(p: Painter, word: string, x: number, y: number, tone: NotchTone): number {
    const w = textWidth(word, 'block', 1) + 4;
    p.rect(x, y, w, 1, tone);
    p.rect(x, y + 8, w, 1, tone);
    p.rect(x, y, 1, 9, tone);
    p.rect(x + w - 1, y, 1, 9, tone);
    p.block(word, x + 2, y + 2, tone, 1);
    return w;
  }

  private warn(p: Painter, x: number, y: number, count: number): void {
    p.rect(x, y, 9, 9, 'scar');
    p.block('!', x + 3, y + 2, this.t % 12 < 6 ? 'fissure' : 'ember', 1);
    p.mono(String(count), x + 11, y, 'fissure', 8, { bold: true });
  }

  /** The lava channel from the cone's foot along the vents: lit up to the vent it is on. */
  private channel(p: Painter, x0: number, x1: number, y: number, curX: number, running: boolean, ok: boolean): void {
    const t = this.t;
    for (let x = x0; x < x1; x++) {
      const lit = running ? x <= curX : ok;
      let c: NotchTone;
      let c2: NotchTone;
      if (lit && ok) {
        c = (x + t) % 13 === 0 ? 'glass' : x % 5 !== 0 ? 'obsidian-dark' : 'obsidian';
        c2 = 'obsidian-deep';
      } else if (lit) {
        const crust = ((x - Math.floor(t * 0.7)) % 14 + 14) % 14 < 3;
        c = crust ? 'crust' : ((x - t * 2) % 6 + 6) % 6 < 3 ? 'lava' : 'ember';
        c2 = 'magma';
      } else {
        c = 'pit';
        c2 = 'pit-deep';
      }
      p.px(x, y, c);
      p.px(x, y + 1, c2);
      if (lit && !ok && x === Math.round(curX)) {
        p.px(x, y - 1, 'glow');
        p.px(x + 1, y - 1, 'lava');
      }
    }
  }

  private slot(p: Painter, x: number, y: number, w: number): void {
    p.rect(x, y, w, 18, 'slot');
    p.rect(x, y, w, 1, 'pit');
    p.rect(x, y + 17, w, 1, 'rock-shadow');
    for (let i = 0; i < w; i += 5) {
      if ((i * 11 + Math.floor(this.t / 2)) % 23 < 2) {
        p.px(x + i, y + 1 + ((this.t + i) % 15), 'ash-dark');
      }
    }
  }

  /** The ticker: the newest message typed in lava, cooling to ash, with a cursor while it types. */
  private ticker(p: Painter, state: NotchViewState, x: number, y: number, w: number, prefix: string | null): void {
    this.slot(p, x, y, w);
    let tx = x + 8;
    if (prefix !== null) {
      tx += p.mono(prefix, tx, y + 4, 'ink-dim', 9, { bold: true }) + 6;
    }
    const ticker = state.ticker;
    if (ticker.kind === 'foreign') {
      p.mono(state.runs.length === 1 ? WORDS.term : WORDS.noMsg, tx, y + 4, 'ink-dim', 9);
      return;
    }
    const forge = ticker.kind === 'waiting' ? forgeLine(state) : null;
    if (ticker.kind !== 'message' && forge === null) {
      p.mono('…', tx, y + 4, 'ink-dim', 10);
      return;
    }
    const text = fitText(ticker.kind === 'message' ? ticker.text : forge?.text ?? '', x + w - 8 - tx, 10);
    const shown = this.typed(p, text, tx, y + 4, 10, this.tickerAt, 0.5);
    const advance = 10 * MONO_ADVANCE;
    const age = this.t - this.tickerAt;
    for (let i = 0; i < shown; i += 2) {
      const a = age - i * 0.5;
      if (a >= 3 && a < 16) {
        const k = a - 3;
        p.px(tx + i * advance + advance / 2 + Math.sin(k * 0.7 + i) * 1.5, y + 3 - k * 0.4, ASH[k < 5 ? 0 : k < 10 ? 1 : 2] ?? 'ash');
      }
    }
    if (shown < text.length) {
      const cx = tx + Math.round(shown * advance);
      p.rect(cx, y + 6, advance, 9, 'ember');
      p.rect(cx, y + 6, advance, 1, 'glow');
      p.px(cx + (this.t % 3), y + 4, 'ash-mid');
    }
  }

  /** Types `text` from tick `since` (a character per `pace` ticks), each character cooling from white hot to ash; returns how many are shown. */
  private typed(p: Painter, text: string, x: number, y: number, size: number, since: number, pace: number): number {
    const advance = size * MONO_ADVANCE;
    let shown = 0;
    let run = '';
    let runTone: NotchTone | null = null;
    let runAt = 0;
    const flush = (): void => {
      if (runTone !== null && run !== '') {
        p.mono(run, x + Math.round(runAt * advance), y, runTone, size);
      }
    };
    for (let i = 0; i < text.length; i++) {
      const a = this.t - (since + i * pace);
      if (a < 0) {
        break;
      }
      const tone = coolTone(a);
      if (tone !== runTone) {
        flush();
        run = '';
        runTone = tone;
        runAt = i;
      }
      run += text[i] ?? '';
      shown++;
    }
    flush();
    return shown;
  }
}

/** What names a run on the panel: its scoping doc, or its pipeline when it has none. */
function runName(run: { readonly doc: string | null; readonly pipeline: string }): string {
  return run.doc ?? run.pipeline;
}

/**
 * The ticker of runs that have said nothing yet (command steps, or before the first message): the
 * newest run and what it is doing, as a forge line, e.g. `build · 02-auth-api erupting`.
 */
function forgeLine(state: NotchViewState): { readonly speaker: string; readonly text: string } | null {
  const run = state.runs[0];
  if (run === undefined) {
    return null;
  }
  const step = run.steps[Math.min(run.current, run.steps.length - 1)]?.label;
  if (step === undefined) {
    return { speaker: runName(run), text: WORDS.heating };
  }
  const slice = run.stack?.slices[run.stack.current]?.label;
  const verb = run.status === 'paused' ? WORDS.banked : WORDS.erupting;
  return { speaker: runName(run), text: slice === undefined ? `${step} · ${verb}` : `${step} · ${slice} ${verb}` };
}

/** A ticker character's tone by its age in ticks: white hot, lava, ember, cooling, then ash. */
function coolTone(age: number): NotchTone {
  if (age < 2) {
    return 'glow';
  }
  if (age < 4) {
    return 'lava';
  }
  if (age < 7) {
    return 'ember';
  }
  if (age < 11) {
    return 'cooling';
  }
  return age < 16 ? 'ash-text' : 'ash-text-pale';
}

function statusTone(status: NotchStepStatus): NotchTone {
  switch (status) {
    case 'running':
      return 'lava';
    case 'done':
      return 'obsidian';
    case 'reused':
      return 'basalt-hi';
    case 'failed':
      return 'fissure';
    case 'skipped':
      return 'rock-mid';
    case 'pending':
      return 'ink-dim';
  }
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  if (m < 60) {
    return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  }
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

function ago(ms: number): string {
  const m = ms / 60_000;
  if (m < 1) {
    return 'just now';
  }
  return m < 60 ? `${Math.round(m)}m ago` : `${Math.floor(m / 60)}h ${Math.round(m % 60)}m ago`;
}
