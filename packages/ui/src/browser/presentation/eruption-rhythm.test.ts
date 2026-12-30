import { describe, expect, it } from 'vitest';
import { BURST_TICKS, EruptionRhythm } from './eruption-rhythm';
import type { EruptionActivity, EruptionBeat } from './eruption-rhythm';
import { seededRandom } from './volcano-scene';

function beats(rhythm: EruptionRhythm, ticks: number): EruptionBeat[] {
  return Array.from({ length: ticks }, () => rhythm.step());
}

function starts(list: readonly EruptionBeat[]): number[] {
  return list.flatMap((beat, i) => beat.burstStarted ? [i + 1] : []);
}

describe('eruption-rhythm', () => {
  it('bursts on a fixed beat without jitter: every 55 ticks erupting, every 110 smouldering, never when quiet', () => {
    const at = (activity: EruptionActivity): number[] => starts(beats(new EruptionRhythm(activity, seededRandom(1)), 330));
    expect(at('erupt')).toEqual([55, 110, 165, 220, 275, 330]);
    expect(at('smoulder')).toEqual([110, 220, 330]);
    expect(at('dormant')).toEqual([]);
    expect(at('cold')).toEqual([]);
  });

  it('draws no random number without jitter', () => {
    let draws = 0;
    const rhythm = new EruptionRhythm('erupt', () => {
      draws++;
      return 0.5;
    });
    beats(rhythm, 200);
    expect(draws).toBe(0);
  });

  it('jitters the cadence under a seed, repeatably, around the activity interval', () => {
    const cadence = (seed: number): number[] => starts(beats(new EruptionRhythm('erupt', seededRandom(seed), { jitter: 0.3 }), 1100));
    const a = cadence(42);
    expect(a).toEqual(cadence(42));
    expect(a).not.toEqual(cadence(43));
    const gaps = a.slice(1).map((t, i) => t - (a[i] ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(Math.floor(55 * 0.7));
    expect(Math.max(...gaps)).toBeLessThanOrEqual(Math.ceil(55 * 1.3));
    expect(new Set(gaps).size).toBeGreaterThan(1);
  });

  it('lasts BURST_TICKS ticks and spawns harder while it bursts', () => {
    const list = beats(new EruptionRhythm('smoulder', seededRandom(1)), 120);
    // The tick-0 burst carries over from construction (as the homepage volcano always had it); count the next one.
    expect(list.slice(10).filter(beat => beat.bursting)).toHaveLength(BURST_TICKS);
    const burst = list[110];
    const calm = list[50];
    expect(burst?.rates.smoke).toBeGreaterThan(calm?.rates.smoke ?? 0);
    expect(burst?.rates.emberCount).toBe(3);
    expect(calm?.rates.emberCount).toBe(1);
    expect(burst?.heat).toBe(0.8);
    expect(calm?.heat).toBe(0.5);
  });

  it('eases heat to a new activity instead of jumping', () => {
    const rhythm = new EruptionRhythm('dormant', seededRandom(1));
    beats(rhythm, 10);
    rhythm.setActivity('erupt');
    const heats = beats(rhythm, 10).map(beat => beat.heat);
    expect(heats[0]).toBeGreaterThan(0);
    expect(heats[0]).toBeLessThan(0.5);
    for (let i = 1; i < heats.length; i++) {
      expect(heats[i]).toBeGreaterThanOrEqual(heats[i - 1] ?? 0);
    }
    expect(heats.at(-1)).toBe(1);
  });

  it('keeps the time since the last burst when the tempo changes, and does not burst at once on waking', () => {
    const rhythm = new EruptionRhythm('smoulder', seededRandom(1));
    beats(rhythm, 60);
    rhythm.setActivity('erupt');
    // 60 ticks since the burst at 0 is past the erupting interval of 55: it bursts on the next tick.
    expect(rhythm.step().burstStarted).toBe(true);
    const waking = new EruptionRhythm('dormant', seededRandom(1));
    beats(waking, 5);
    waking.setActivity('erupt');
    expect(waking.step().bursting).toBe(false);
  });
});
