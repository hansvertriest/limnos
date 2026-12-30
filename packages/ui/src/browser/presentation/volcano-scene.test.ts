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
    expect(count(lines, ['v-em', 'v-lv', 'v-lc'])).toBe(0);
    expect(count(lines, ['v-sw', 'v-sm', 'v-sf'])).toBeLessThan(4);
    expect(count(lines, ['v-rk'])).toBeGreaterThan(50);
  });

  it('goes grey when cold: nothing but rock', () => {
    const lines = run('cold', 60);
    expect(count(lines, ['v-sw', 'v-sm', 'v-sf', 'v-em', 'v-lv', 'v-lc'])).toBe(0);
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
    const after = count(run('smoulder', 116), ['v-sw', 'v-sm', 'v-sf']);
    const before = count(run('smoulder', 108), ['v-sw', 'v-sm', 'v-sf']);
    expect(after).toBeGreaterThan(before);
    expect(count(run('smoulder', 112), ['v-lv'])).toBeGreaterThan(0);
  });

  it('runs lava down the channel only while runs are in the fire', () => {
    const flowing = scene('erupt', 10).channel();
    expect(flowing).toHaveLength(4);
    expect(count(flowing, ['v-lv', 'v-lc'])).toBe(4);
    expect(count(scene('smoulder', 10).channel(), ['v-lv', 'v-lc'])).toBe(0);
  });

  it('names every tone with the v- prefix, so no app-wide class can restyle a cell', () => {
    const tones = new Set([...run('erupt', 30), ...run('smoulder', 112), ...run('cold', 10), ...scene('erupt', 5).channel()]
      .flat().map(r => r.tone).filter(tone => tone !== null));
    expect(tones.size).toBeGreaterThan(4);
    for (const tone of tones) {
      expect(tone).toMatch(/^v-[a-z]{2}$/);
    }
  });

  it('keeps the volcano foot solid when nothing flows', () => {
    for (const lines of [run('dormant', 20), run('cold', 20), run('smoulder', 20)]) {
      const ground = lines.at(-1)?.map(r => r.text).join('').trim() ?? '';
      expect(ground).toMatch(/^_+\/_+\\_+$/);
    }
  });

  it('replays exactly with the same seed', () => {
    expect(run('erupt', 25)).toEqual(run('erupt', 25));
  });
});

/**
 * The homepage volcano's whole output under a seed, as one FNV-1a hash per activity: frame, channel,
 * bursting and heat for 240 ticks. Recorded before burst timing moved to eruption-rhythm, so a
 * refactor that changes a single cell, a random draw or a burst tick fails here.
 */
describe('volcano-scene output', () => {
  const fingerprint = (activity: VolcanoActivity): string => {
    const volcano = new VolcanoScene(activity, seededRandom(1209));
    let hash = 0x811c9dc5;
    const feed = (text: string): void => {
      for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
      }
    };
    for (let i = 0; i < 240; i++) {
      feed(JSON.stringify([volcano.frame(), volcano.channel(), volcano.bursting, volcano.heat]));
      volcano.step();
    }
    return hash.toString(16);
  };

  it('is unchanged for every activity', () => {
    expect({ cold: fingerprint('cold'), dormant: fingerprint('dormant'), smoulder: fingerprint('smoulder'), erupt: fingerprint('erupt') })
      .toEqual(GOLDEN);
  });
});

const GOLDEN = { cold: '66a7a415', dormant: '80d9f05a', smoulder: '3bbe44ed', erupt: '54b2db0c' };
