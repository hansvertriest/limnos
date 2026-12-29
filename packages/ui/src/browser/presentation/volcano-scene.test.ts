import { describe, expect, it } from 'vitest';
import { seededRandom, VolcanoScene } from './volcano-scene';
import type { VolcanoActivity, VolcanoLine, VolcanoTone } from './volcano-scene';

function scene(activity: VolcanoActivity, ticks: number): VolcanoScene {
  const volcano = new VolcanoScene(activity, seededRandom(7));
  for (let i = 0; i < ticks; i++) {
    volcano.step();
  }
  return volcano;
}

function run(activity: VolcanoActivity, ticks: number): readonly VolcanoLine[] {
  return scene(activity, ticks).frame();
}

function count(lines: readonly VolcanoLine[], tones: readonly VolcanoTone[]): number {
  return lines.flat().filter(r => r.tone !== null && tones.includes(r.tone)).reduce((n, r) => n + r.text.replace(/ /g, '').length, 0);
}

describe('volcano-scene', () => {
  it('draws a grid of the documented size, every line full width', () => {
    const { width, height } = VolcanoScene.size;
    const lines = run('smoulder', 30);
    expect(lines).toHaveLength(height);
    for (const line of lines) {
      expect(line.map(r => r.text).join('')).toHaveLength(width);
    }
  });

  it('lies still when dormant: no embers, no molten lava, at most a wisp of smoke', () => {
    const lines = run('dormant', 40);
    expect(count(lines, ['em', 'lv', 'lc'])).toBe(0);
    expect(count(lines, ['sw', 'sm', 'sf'])).toBeLessThan(4);
    expect(count(lines, ['rk'])).toBeGreaterThan(50);
  });

  it('goes grey when cold: nothing but rock', () => {
    const lines = run('cold', 60);
    expect(count(lines, ['sw', 'sm', 'sf', 'em', 'lv', 'lc'])).toBe(0);
    expect(scene('cold', 60).heat).toBe(0);
  });

  it('erupts in bursts, twice as often while runs are in the fire', () => {
    const bursts = (activity: VolcanoActivity): number => {
      const volcano = new VolcanoScene(activity, seededRandom(3));
      let n = 0;
      for (let i = 0; i < 440; i++) {
        volcano.step();
        n += volcano.bursting ? 1 : 0;
      }
      return n;
    };
    expect(bursts('smoulder')).toBeGreaterThan(0);
    expect(bursts('erupt')).toBe(bursts('smoulder') * 2);
    expect(bursts('dormant')).toBe(0);
  });

  it('smokes harder in a burst than between bursts', () => {
    // A burst runs over ticks 110..115 when smouldering; the plume is thick right after it.
    const after = count(run('smoulder', 116), ['sw', 'sm', 'sf']);
    const before = count(run('smoulder', 108), ['sw', 'sm', 'sf']);
    expect(after).toBeGreaterThan(before);
    expect(count(run('smoulder', 112), ['lv'])).toBeGreaterThan(0);
  });

  it('runs lava down the channel only while runs are in the fire', () => {
    const flowing = scene('erupt', 10).channel();
    expect(flowing).toHaveLength(4);
    expect(count(flowing, ['lv', 'lc'])).toBe(4);
    expect(count(scene('smoulder', 10).channel(), ['lv', 'lc'])).toBe(0);
  });

  it('replays exactly with the same seed', () => {
    expect(run('erupt', 25)).toEqual(run('erupt', 25));
  });
});
