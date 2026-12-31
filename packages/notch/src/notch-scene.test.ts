import { describe, expect, it } from 'vitest';
import { seededRandom } from '@limnos/ui/browser-kit';
import type { NotchFrame, NotchPrimitive } from './notch-frame';
import { NotchScene } from './notch-scene';
import { DEFAULT_GEOMETRY, NOTCH_PANEL } from './notch-shell-protocol';
import type { NotchGeometry } from './notch-shell-protocol';
import type { NotchRun, NotchViewState } from './notch-view-state';

function run(id: string, overrides: Partial<NotchRun> = {}): NotchRun {
  return {
    id, doc: null, pipeline: 'scope-to-pr', status: 'running', mode: null, owned: true,
    steps: [
      { label: 'scope', status: 'done' }, { label: 'plan', status: 'reused' }, { label: 'build', status: 'running' },
      { label: 'review', status: 'pending' }, { label: 'pr', status: 'pending' },
    ],
    current: 2, stack: null, progress: 0.45, elapsedMs: 754_000, costUsd: 1.23, commits: 3, sha: 'e41b07d', warnings: 1, messages: 4, error: null,
    ...overrides,
  };
}

const idle: NotchViewState = {
  online: true, activity: 'smoulder', runs: [], overflow: 0, ticker: { kind: 'idle' },
  recent: [{ id: 'r', doc: null, pipeline: 'scope-to-pr', ok: true, costUsd: 0.8, durationMs: 600_000, agoMs: 3_600_000 }], todayCostUsd: 2.4, banner: null, ignites: [],
};

const STATES: Record<string, NotchViewState> = {
  offline: { ...idle, online: false, activity: 'cold', recent: [], todayCostUsd: 0 },
  dormant: { ...idle, activity: 'dormant', recent: [] },
  idle,
  one: { ...idle, activity: 'erupt', runs: [run('a')], ticker: { kind: 'message', runId: 'a', doc: null, pipeline: 'scope-to-pr', text: 'Reading packages/ui/src/server/ui-server.ts to see how static files are served', ageMs: 4000 } },
  three: {
    ...idle, activity: 'erupt', overflow: 2, ticker: { kind: 'foreign' },
    runs: [run('a', { mode: 'patch', doc: 'Checkout v2 with a much longer name' }), run('b', { status: 'paused', owned: false }), run('c', { mode: 'reforge', progress: 0.9, doc: 'Auth api' })],
  },
  stack: {
    ...idle, activity: 'erupt', ticker: { kind: 'waiting' },
    runs: [run('s', {
      doc: 'Billing export',
      stack: { step: 'build', current: 1, slices: [{ label: '01-schema', status: 'done' }, { label: '02-auth-api', status: 'running' }, { label: '03-ui', status: 'pending' }] },
    })],
  },
  forged: { ...idle, banner: { kind: 'forged', run: run('f', { status: 'succeeded', progress: 1, current: 5 }), failedAt: null, ageMs: 1000 } },
  cracked: { ...idle, banner: { kind: 'cracked', run: run('x', { status: 'failed', error: 'tests failed' }), failedAt: 'build', ageMs: 1000 } },
};

const GEOMETRIES: Record<string, NotchGeometry> = {
  fake: DEFAULT_GEOMETRY,
  real: { notchWidth: 200, notchHeight: 32, real: true },
  wide: { notchWidth: 320, notchHeight: 60, real: true },
};

function outside(frame: NotchFrame, p: NotchPrimitive): boolean {
  const { width, height } = frame.bounds;
  if (p.kind === 'rect') {
    return p.x < 0 || p.y < 0 || p.x + p.w > width || p.y + p.h > height;
  }
  if (p.kind === 'pixels') {
    for (let i = 0; i < p.points.length; i += 2) {
      const x = p.points[i] ?? -1;
      const y = p.points[i + 1] ?? -1;
      if (x < 0 || y < 0 || x >= width || y >= height) {
        return true;
      }
    }
    return false;
  }
  return p.x < 0 || p.y < 0 || p.x >= width || p.y >= height;
}

/** Collapsed, then opened, then closed again: every frame of it. */
function play(geometry: NotchGeometry, state: NotchViewState, seed = 5): NotchFrame[] {
  const scene = new NotchScene(geometry, seededRandom(seed));
  const frames: NotchFrame[] = [];
  for (let t = 0; t < 120; t++) {
    scene.step(state, t >= 40 && t < 90);
    frames.push(scene.frame());
  }
  return frames;
}

function texts(frame: NotchFrame): string[] {
  return frame.primitives.flatMap(p => (p.kind === 'text' ? [p.text] : []));
}

describe('notch-scene', () => {
  it('sizes its window to the panel, wider for a wide notch', () => {
    const fake = new NotchScene(DEFAULT_GEOMETRY, seededRandom(1));
    expect(fake.bounds.width).toBeGreaterThanOrEqual(NOTCH_PANEL.width);
    expect(fake.bounds.height).toBe(NOTCH_PANEL.height);
    const wide = new NotchScene(GEOMETRIES['wide'] ?? DEFAULT_GEOMETRY, seededRandom(1));
    expect(wide.bounds.width).toBeGreaterThan(fake.bounds.width);
  });

  for (const [geometryName, geometry] of Object.entries(GEOMETRIES)) {
    for (const [stateName, state] of Object.entries(STATES)) {
      it(`keeps every primitive in bounds: ${stateName}, ${geometryName} notch`, () => {
        const frames = play(geometry, state);
        for (const frame of frames) {
          const stray = frame.primitives.filter(p => outside(frame, p));
          expect(stray).toEqual([]);
        }
        expect(frames.at(60)?.primitives.length ?? 0).toBeGreaterThan(0);
      });
    }
  }

  it('is seeded: the same seed draws the same frames', () => {
    const state = STATES['three'] ?? idle;
    expect(play(DEFAULT_GEOMETRY, state, 9)).toEqual(play(DEFAULT_GEOMETRY, state, 9));
  });

  it('opens on expand and closes back', () => {
    const scene = new NotchScene(DEFAULT_GEOMETRY, seededRandom(2));
    scene.step(idle, false);
    expect(scene.expansion).toBe(0);
    for (let t = 0; t < 6; t++) {
      scene.step(idle, true);
    }
    expect(scene.expansion).toBe(1);
    for (let t = 0; t < 6; t++) {
      scene.step(idle, false);
    }
    expect(scene.expansion).toBe(0);
  });

  it('writes FORGED and CRACKED on the panel of a run that just ended', () => {
    const forged = play(DEFAULT_GEOMETRY, STATES['forged'] ?? idle).slice(60, 90).flatMap(texts);
    const cracked = play(DEFAULT_GEOMETRY, STATES['cracked'] ?? idle).slice(60, 90).flatMap(texts);
    expect(forged.join(' ')).toContain('FORGED');
    expect(cracked.join(' ')).toContain('CRACKED');
  });

  it('says +n on the panel when more runs are in the fire than shown', () => {
    const panel = play(DEFAULT_GEOMETRY, STATES['three'] ?? idle).slice(60, 90).flatMap(texts);
    expect(panel).toContain('+2');
    expect(panel).toContain('more');
  });

  it('tickers the run and what it is doing while no run has spoken', () => {
    const ticker = play(DEFAULT_GEOMETRY, { ...idle, activity: 'erupt', ticker: { kind: 'waiting' }, runs: [run('a'), run('b', { pipeline: 'fix-bug' })] })
      .slice(80, 90).flatMap(texts).join(' ');
    expect(ticker).toContain('scope-to-pr ▸');
    expect(ticker).toContain('build · erupting');
  });

  it('names a run by its scoping doc, with the pipeline smaller and in ash below it', () => {
    for (const state of [STATES['stack'], STATES['three']]) {
      const panel = (play(DEFAULT_GEOMETRY, state ?? idle)[80]?.primitives ?? []).filter(p => p.kind === 'text');
      const doc = panel.find(p => p.text.startsWith('Billing export') || p.text.startsWith('Auth api'));
      expect(doc?.tone).toBe('ink');
      const below = panel.find(p => p.text === 'scope-to-pr' && p.x === doc?.x);
      expect(below?.tone).toBe('ash');
      expect(below?.size).toBeLessThan(doc?.size ?? 0);
      expect(below?.y).toBeGreaterThan(doc?.y ?? Infinity);
    }
  });

  it('names a run without a scoping doc by its pipeline alone', () => {
    const panel = (play(DEFAULT_GEOMETRY, STATES['one'] ?? idle)[80]?.primitives ?? []).filter(p => p.kind === 'text');
    const names = panel.filter(p => p.text === 'scope-to-pr');
    expect(names.map(p => p.tone)).toEqual(['ink']);
    expect(panel.some(p => p.tone === 'ash')).toBe(false);
  });

  it('names ended runs and the ticker speaker by the doc, falling back to the pipeline', () => {
    const recent = [{ ...idle.recent[0], id: 'r1', doc: 'Checkout v2' }, { ...idle.recent[0], id: 'r2', pipeline: 'fix-bug' }] as NotchViewState['recent'];
    const ended = play(DEFAULT_GEOMETRY, { ...idle, recent })[80]?.primitives.filter(p => p.kind === 'text').map(p => p.text) ?? [];
    expect(ended).toContain('Checkout v2');
    expect(ended).toContain('fix-bug');
    expect(ended).not.toContain('scope-to-pr');
    const runs = [run('a', { doc: 'Auth api' }), run('b', { pipeline: 'fix-bug' })];
    const waiting = play(DEFAULT_GEOMETRY, { ...idle, activity: 'erupt', ticker: { kind: 'waiting' }, runs }).slice(80, 90).flatMap(texts).join(' ');
    expect(waiting).toContain('Auth api ▸');
    const message = { kind: 'message', runId: 'b', doc: 'Billing export', pipeline: 'fix-bug', text: 'hi', ageMs: 0 } as const;
    const spoken = play(DEFAULT_GEOMETRY, { ...idle, activity: 'erupt', ticker: message, runs }).slice(80, 90).flatMap(texts).join(' ');
    expect(spoken).toContain('Billing export ▸');
  });

  it('keeps falling lava just under the lip while collapsed', () => {
    const scene = new NotchScene(DEFAULT_GEOMETRY, seededRandom(3));
    const busy = STATES['three'] ?? idle;
    let lowest = 0;
    for (let t = 0; t < 300; t++) {
      scene.step(busy, false);
      for (const p of scene.frame().primitives) {
        if (p.kind === 'pixels') {
          for (let i = 1; i < p.points.length; i += 2) {
            lowest = Math.max(lowest, p.points[i] ?? 0);
          }
        }
      }
    }
    expect(lowest).toBeLessThan(DEFAULT_GEOMETRY.notchHeight + 6 + 16);
  });
});
