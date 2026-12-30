/**
 * @mechanic eruption-rhythm
 * @responsibility Own the forge's tempo per activity: when a burst comes, how long it lasts, what it spawns and how hot the crater gets, so the homepage volcano and the notch erupt alike.
 * @hides The rates per activity (smoke and embers between bursts and during one), the burst interval and its optional jitter, the burst length, the heat per activity and burst, and the ramp that eases heat to a new activity, all driven by an injected random.
 * @interface new EruptionRhythm(activity, random, { jitter }?); step() → { bursting, burstStarted, heat, rates }; setActivity(activity) changes the tempo without a jump; bursting and heat read the current beat.
 * @rejected Copying the volcano's rate table into the notch: two volcanoes that should breathe together drift apart as soon as one is tuned.
 */

/**
 * How busy the forge is: `cold` the server is out of reach, `dormant` no runs at all, `smoulder`
 * nothing running, `erupt` runs in the fire.
 */
export type EruptionActivity = 'cold' | 'dormant' | 'smoulder' | 'erupt';

/** A source of numbers in [0, 1). */
export type Random = () => number;

/** What to spawn this tick. */
export interface EruptionRates {
  /** Smoke puffs per tick (a fraction carries over to the next tick). */
  readonly smoke: number;
  /** The chance of a spray of embers (or bombs) this tick. */
  readonly ember: number;
  /** How many embers one spray throws. */
  readonly emberCount: number;
}

/** One tick of the rhythm. */
export interface EruptionBeat {
  readonly bursting: boolean;
  /** A burst began on this tick. */
  readonly burstStarted: boolean;
  /** How hot the crater glows, 0 (cold) to 1 (erupting). */
  readonly heat: number;
  readonly rates: EruptionRates;
}

export interface EruptionTempo {
  /** How much each interval between bursts may vary, as a share of it (0: a fixed beat). */
  readonly jitter: number;
}

interface ActivityRates {
  readonly smoke: number;
  readonly burstSmoke: number;
  readonly ember: number;
  readonly burstEmber: number;
  /** Ticks from one burst to the next; 0 is never. */
  readonly burstEvery: number;
}

const RATES: Readonly<Record<EruptionActivity, ActivityRates>> = {
  cold: { smoke: 0, burstSmoke: 0, ember: 0, burstEmber: 0, burstEvery: 0 },
  // A rare wisp from a cold crater.
  dormant: { smoke: 1 / 70, burstSmoke: 0, ember: 0, burstEmber: 0, burstEvery: 0 },
  smoulder: { smoke: 0.5, burstSmoke: 3.4, ember: 0.02, burstEmber: 1, burstEvery: 110 },
  erupt: { smoke: 0.5, burstSmoke: 3.4, ember: 0.02, burstEmber: 1, burstEvery: 55 },
};

/** Ticks a burst lasts. */
export const BURST_TICKS = 6;
/** Ticks the heat takes to ease to a new activity's. */
const HEAT_RAMP = 8;

/** The forge's beat: a small state machine stepped once per tick. */
export class EruptionRhythm {
  /** Ticks since the last burst began. */
  private phase = 0;
  private interval: number;
  private rampFrom = 0;
  private rampLeft = 0;

  constructor(private activity: EruptionActivity, private readonly random: Random, private readonly tempo: EruptionTempo = { jitter: 0 }) {
    this.interval = this.nextInterval();
  }

  public get bursting(): boolean {
    return this.interval > 0 && this.phase < BURST_TICKS;
  }

  public get heat(): number {
    const target = heatOf(this.activity, this.bursting);
    if (this.rampLeft <= 0) {
      return target;
    }
    const t = 1 - this.rampLeft / HEAT_RAMP;
    return this.rampFrom + (target - this.rampFrom) * t;
  }

  public get rates(): EruptionRates {
    const rates = RATES[this.activity];
    const burst = this.bursting;
    return {
      smoke: burst ? rates.burstSmoke : rates.smoke,
      ember: burst ? rates.burstEmber : rates.ember,
      emberCount: burst || this.activity === 'erupt' ? 3 : 1,
    };
  }

  /** Advances one tick; a new burst starts once the interval since the last one has passed. */
  public step(): EruptionBeat {
    this.phase++;
    let started = false;
    if (this.interval > 0 && this.phase >= this.interval) {
      this.phase = 0;
      started = true;
      this.interval = this.nextInterval();
    }
    if (this.rampLeft > 0) {
      this.rampLeft--;
    }
    return { bursting: this.bursting, burstStarted: started, heat: this.heat, rates: this.rates };
  }

  /** A new activity keeps the time since the last burst, so the beat speeds up or slows down, and eases the heat over a few ticks. */
  public setActivity(activity: EruptionActivity): void {
    if (activity === this.activity) {
      return;
    }
    this.rampFrom = this.heat;
    this.rampLeft = HEAT_RAMP;
    const quiet = this.interval === 0;
    this.activity = activity;
    this.interval = this.nextInterval();
    if (quiet && this.interval > 0) {
      // Waking up: the first burst is a whole interval away, not due at once.
      this.phase = BURST_TICKS;
    }
  }

  private nextInterval(): number {
    const every = RATES[this.activity].burstEvery;
    if (every === 0 || this.tempo.jitter <= 0) {
      return every;
    }
    return Math.max(BURST_TICKS + 1, Math.round(every * (1 + (this.random() * 2 - 1) * this.tempo.jitter)));
  }
}

function heatOf(activity: EruptionActivity, bursting: boolean): number {
  switch (activity) {
    case 'erupt':
      return 1;
    case 'smoulder':
      return bursting ? 0.8 : 0.5;
    default:
      return 0;
  }
}
