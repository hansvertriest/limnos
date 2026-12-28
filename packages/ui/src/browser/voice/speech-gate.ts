/** @mechanic voice-listener */

/** How the gate tells speech from the room. */
export interface GateTuning {
  /** The quietest loudness (RMS) that can count as speech, whatever the room. */
  readonly minLevel: number;
  /** Speech is this many times louder than the room's noise floor. */
  readonly overFloor: number;
  /** Loud this long before it counts as speech, so a click isn't. */
  readonly startMs: number;
  /** Quiet this long and the utterance is over. */
  readonly endMs: number;
  /** An utterance is cut after this long, so a noise that got louder doesn't record forever. */
  readonly maxMs: number;
}

export const HANDS_FREE: GateTuning = { minLevel: 0.012, overFloor: 3, startMs: 150, endMs: 900, maxMs: 30_000 };

/**
 * Hands-free voice activity by loudness (a small state machine): it follows the room's noise floor
 * while nobody speaks, says `start` once the level has stayed above it for `startMs`, and `end`
 * once it has stayed below for `endMs`.
 */
export class SpeechGate {
  private floor: number | undefined;
  private speaking = false;
  /** How long the level has been on the other side of the threshold. */
  private run = 0;
  /** How long the utterance going on has lasted. */
  private length = 0;

  constructor(private readonly tuning: GateTuning = HANDS_FREE) {}

  public get threshold(): number {
    return Math.max(this.tuning.minLevel, (this.floor ?? 0) * this.tuning.overFloor);
  }

  /** One frame of `ms` at loudness `level`: `start` or `end` when speech begins or ends with it. */
  public feed(level: number, ms: number): 'start' | 'end' | null {
    if (this.floor === undefined) {
      // The first frame is the room.
      this.floor = level;
      return null;
    }
    const loud = level > (this.speaking ? this.threshold * 0.7 : this.threshold);
    if (!this.speaking) {
      if (!loud) {
        this.floor = this.floor * 0.95 + level * 0.05;
        this.run = 0;
        return null;
      }
      this.run += ms;
      if (this.run >= this.tuning.startMs) {
        this.speaking = true;
        this.run = 0;
        this.length = 0;
        return 'start';
      }
      return null;
    }
    this.length += ms;
    if (this.length >= this.tuning.maxMs) {
      // Whatever kept it loud is the room now.
      this.floor = level;
      this.speaking = false;
      this.run = 0;
      return 'end';
    }
    if (loud) {
      this.run = 0;
      return null;
    }
    this.run += ms;
    if (this.run >= this.tuning.endMs) {
      this.speaking = false;
      this.run = 0;
      return 'end';
    }
    return null;
  }

  /** Forget the utterance going on (paused, or switched away). */
  public reset(): void {
    this.speaking = false;
    this.run = 0;
  }
}
