/**
 * @mechanic volcano-scene
 * @responsibility Simulate the home screen's ASCII volcano: smoke billowing from the crater, embers spat into the sky in bursts, lava flickering down its flanks and along the channel at its foot.
 * @hides A small particle system on a character grid. Hides the mountain's art, how smoke puffs rise, spread and thin with age, how embers arc and fall, how the activity (cold, dormant, smouldering, erupting) sets the spawn rates and how often a burst comes, when the flanks and the lava channel glow, and merging cells into runs of one tone.
 * @interface new VolcanoScene(activity, random?); step() advances one tick; frame() → lines of { tone, text } runs; channel() → the lava channel's lines; bursting and heat (0..1, for the crater's glow). seededRandom(seed) for a repeatable scene (tests, the reduced-motion still).
 * @rejected A canvas or SVG animation: the volcano is meant to be ASCII, and text in a `<pre>` follows the theme's colours and font sizes for free. A list of hand-drawn frames: it loops visibly and can't react to how busy the forge is.
 */

/**
 * How busy the forge is: `cold` the server is out of reach (a grey, dead volcano), `dormant` no runs
 * at all, `smoulder` nothing running, `erupt` runs in the fire.
 */
export type VolcanoActivity = 'cold' | 'dormant' | 'smoulder' | 'erupt';

/**
 * The colour of a cell, as the stylesheet's class: `v-sw` smoke lit warm by the crater, `v-sm` smoke,
 * `v-sf` thin old smoke, `v-em` an ember, `v-lv` molten lava, `v-lc` cooling lava, `v-rk` rock,
 * `v-rr` grey ash (the cold volcano's smoke). The `v-` prefix keeps them clear of the app's other
 * classes (`.sm` is a small button), so no rule outside the volcano can change a cell's width.
 */
export type VolcanoTone = 'v-sw' | 'v-sm' | 'v-sf' | 'v-em' | 'v-lv' | 'v-lc' | 'v-rk' | 'v-rr';

/** A run of cells in one tone; `null` is empty sky. */
export interface VolcanoRun {
  readonly tone: VolcanoTone | null;
  readonly text: string;
}

export type VolcanoLine = readonly VolcanoRun[];

/** A source of numbers in [0, 1). */
export type Random = () => number;

/** A small linear congruential generator, so a scene can be replayed exactly. */
export function seededRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * `@` is molten lava in the crater, `!` a lava flow down a flank; anything else is rock. A `!` in the
 * ground row is rock (`_`) while nothing flows, so the volcano's foot has no gaps.
 */
const MOUNTAIN: readonly string[] = [
  '                    __@@@@@@__',
  '                  ,/ @@@@@@@@ \\.',
  '                 /  . !!  !! .  \\',
  '               ,/  .  !    !  ,  \\.',
  '              /  ,   !   .  !   .  \\',
  '            ,/  .   !  ,     !  ,   \\.',
  '           /  ,    !     .    !   .   \\',
  '         ,/  .    !   ,    ,   !    ,  \\.',
  '        /  ,     !  .         . !   .   \\',
  '      ,/  .     !      ,    .    !   ,    \\.',
  '  ___/________!!__________________!!_______\\___',
];

/** Rows of sky above the crater the smoke can fill. */
const SKY_ROWS = 12;
const WIDTH = 50;
/** The crater's centre column, where smoke and embers rise from. */
const CRATER = 25;
/** Rows of the lava channel from the volcano's foot down to the running runs. */
const CHANNEL_ROWS = 4;
/** Smoke glyphs from a fresh, dense puff to a wisp. */
const SMOKE = ['@', '@', 'O', 'O', 'o', 'o', '°', '°', '.', '.', '`'] as const;
const EMBER = ['*', '*', '+', "'", '.'] as const;
const MOLTEN = ['~', '^', '~', '=', '~', '^', '*'] as const;
const FLOW = ['|', '!', ':', '|', ';', '!'] as const;
/** Ticks a burst lasts. */
const BURST_TICKS = 6;

interface Rates {
  /** Smoke puffs per tick, between bursts and during one. */
  readonly smoke: number;
  readonly burstSmoke: number;
  /** The chance of embers per tick, between bursts and during one. */
  readonly ember: number;
  readonly burstEmber: number;
  /** Ticks from one burst to the next; 0 is never. */
  readonly burstEvery: number;
}

const RATES: Readonly<Record<VolcanoActivity, Rates>> = {
  cold: { smoke: 0, burstSmoke: 0, ember: 0, burstEmber: 0, burstEvery: 0 },
  // A rare wisp from a cold crater.
  dormant: { smoke: 1 / 70, burstSmoke: 0, ember: 0, burstEmber: 0, burstEvery: 0 },
  smoulder: { smoke: 0.5, burstSmoke: 3.4, ember: 0.02, burstEmber: 1, burstEvery: 110 },
  erupt: { smoke: 0.5, burstSmoke: 3.4, ember: 0.02, burstEmber: 1, burstEvery: 55 },
};

interface Cell {
  ch: string;
  tone: VolcanoTone | null;
  ember: boolean;
}

interface Particle {
  readonly kind: 'smoke' | 'ember';
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  readonly life: number;
}

/** The volcano: steps its particles and draws a frame. */
export class VolcanoScene {
  private readonly particles: Particle[] = [];
  private tick = 0;
  private spawnDebt = 0;

  constructor(private readonly activity: VolcanoActivity, private readonly random: Random = Math.random) {}

  /** The grid's size in characters, without the channel. */
  public static get size(): { readonly width: number; readonly height: number } {
    return { width: WIDTH, height: SKY_ROWS + MOUNTAIN.length };
  }

  /** Whether the volcano is in a burst right now: thick smoke, an ember fountain, lit flanks. */
  public get bursting(): boolean {
    const every = RATES[this.activity].burstEvery;
    return every > 0 && this.tick % every < BURST_TICKS;
  }

  /** How hot the crater glows, 0 (cold) to 1 (erupting). */
  public get heat(): number {
    switch (this.activity) {
      case 'erupt':
        return 1;
      case 'smoulder':
        return this.bursting ? 0.8 : 0.5;
      default:
        return 0;
    }
  }

  /** Advances one tick: spawns new particles, then moves and ages every particle and drops the dead. */
  public step(): void {
    this.tick++;
    const rates = RATES[this.activity];
    const burst = this.bursting;
    this.spawnDebt += burst ? rates.burstSmoke : rates.smoke;
    while (this.spawnDebt >= 1) {
      this.spawnDebt--;
      this.particles.push({
        kind: 'smoke',
        x: CRATER + (this.random() * 5 - 2.5),
        y: SKY_ROWS - 0.5,
        vx: (this.random() - 0.5) * 0.3,
        vy: -(0.25 + this.random() * 0.3),
        age: 0,
        life: 26 + this.random() * 22,
      });
    }
    if (this.random() < (burst ? rates.burstEmber : rates.ember)) {
      const count = burst || this.activity === 'erupt' ? 3 : 1;
      for (let i = 0; i < count; i++) {
        this.particles.push({
          kind: 'ember',
          x: CRATER + (this.random() * 4 - 2),
          y: SKY_ROWS,
          vx: (this.random() - 0.5) * 1.4,
          vy: -(0.7 + this.random() * 0.8),
          age: 0,
          life: 40,
        });
      }
    }
    const spread = burst ? 0.09 : 0.05;
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      if (p === undefined) {
        continue;
      }
      p.age++;
      p.x += p.vx;
      p.y += p.vy;
      if (p.kind === 'smoke') {
        p.vx += (this.random() - 0.5) * spread;
        p.vy *= 0.985;
      } else {
        p.vy += 0.07;
      }
      if (p.age > p.life || p.y < 0 || p.x < 0 || p.x >= WIDTH || p.y > SKY_ROWS + 1) {
        this.particles.splice(i, 1);
      }
    }
  }

  /** The current picture: sky with smoke and embers, then the mountain with its lava. */
  public frame(): readonly VolcanoLine[] {
    const sky: Cell[][] = Array.from({ length: SKY_ROWS }, () => Array.from({ length: WIDTH }, () => ({ ch: ' ', tone: null, ember: false })));
    const grey = this.activity === 'cold';
    for (const p of this.particles) {
      const cell = sky[Math.round(p.y)]?.[Math.round(p.x)];
      if (cell === undefined) {
        continue;
      }
      const f = p.age / p.life;
      if (p.kind === 'ember') {
        cell.ch = EMBER[Math.min(EMBER.length - 1, Math.floor(f * EMBER.length))] ?? '.';
        cell.tone = grey ? 'v-rr' : 'v-em';
        cell.ember = true;
      } else if (!cell.ember) {
        // Embers glow over smoke.
        cell.ch = SMOKE[Math.min(SMOKE.length - 1, Math.floor(f * SMOKE.length))] ?? '.';
        cell.tone = grey ? 'v-rr' : f < 0.18 ? 'v-sw' : f < 0.6 ? 'v-sm' : 'v-sf';
      }
    }
    const lines: VolcanoLine[] = sky.map(row => merge(row));
    MOUNTAIN.forEach((art, y) => {
      const ground = y === MOUNTAIN.length - 1;
      lines.push(merge(Array.from({ length: WIDTH }, (_, x) => this.mountainCell(art[x] ?? ' ', x, ground))));
    });
    return lines;
  }

  /** The lava channel from the volcano's foot: it flows only while runs are in the fire. */
  public channel(): readonly VolcanoLine[] {
    const flowing = this.activity === 'erupt';
    return Array.from({ length: CHANNEL_ROWS }, (_, i) => merge([
      flowing
        ? { ch: FLOW[(this.tick + i) % FLOW.length] ?? '|', tone: this.random() < 0.4 ? 'v-lv' : 'v-lc' }
        : { ch: ':', tone: 'v-rk' },
    ]));
  }

  private mountainCell(art: string, x: number, ground: boolean): { readonly ch: string; readonly tone: VolcanoTone | null } {
    const quiet = this.activity === 'cold' || this.activity === 'dormant';
    const hot = this.activity === 'erupt' || this.bursting;
    if (art === '@') {
      if (quiet) {
        return { ch: x % 2 === 1 ? '_' : '.', tone: 'v-rk' };
      }
      return { ch: pick(MOLTEN, this.random), tone: this.random() < (hot ? 0.7 : 0.45) ? 'v-lv' : 'v-lc' };
    }
    if (art === '!') {
      // The flanks run with lava only while it erupts.
      if (quiet || !hot) {
        return ground ? { ch: '_', tone: 'v-rk' } : { ch: ' ', tone: null };
      }
      return { ch: pick(FLOW, this.random), tone: this.random() < 0.35 ? 'v-lv' : 'v-lc' };
    }
    return art === ' ' ? { ch: ' ', tone: null } : { ch: art, tone: 'v-rk' };
  }
}

function pick<T>(items: readonly T[], random: Random): T {
  return items[Math.floor(random() * items.length) % items.length] as T;
}

function merge(cells: readonly { readonly ch: string; readonly tone: VolcanoTone | null }[]): VolcanoLine {
  const runs: { tone: VolcanoTone | null; text: string }[] = [];
  for (const cell of cells) {
    const last = runs.at(-1);
    if (last !== undefined && last.tone === cell.tone) {
      last.text += cell.ch;
    } else {
      runs.push({ tone: cell.tone, text: cell.ch });
    }
  }
  return runs;
}
