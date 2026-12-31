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

describe('notch-scene: the run-start flare', () => {
  const ignite = (doc: string | null, overrides: Partial<NotchViewState['ignites'][number]> = {}): NotchViewState['ignites'][number] => ({
    runId: 'n', doc, pipeline: 'forge-std', startedAt: '2026-12-30T13:12:00.000Z', ageMs: 0, queued: false, ...overrides,
  });
  const flaring = (doc: string | null = 'Auth api'): NotchViewState => ({
    ...idle, activity: 'erupt', ticker: { kind: 'waiting' },
    runs: [run('n', { doc, pipeline: 'forge-std', steps: [{ label: 'scope', status: 'running' }, { label: 'build', status: 'pending' }], current: 0, progress: 0 }), run('a')],
    ignites: [ignite(doc)],
  });

  /** Every frame of a flare from its start, collapsed or expanded (opened before it starts). */
  function flare(geometry: NotchGeometry, state: NotchViewState, expanded: boolean, ticks = 60, options = {}): NotchFrame[] {
    const scene = new NotchScene(geometry, seededRandom(4), options);
    const before = { ...state, ignites: [] };
    for (let t = 0; t < 12; t++) {
      scene.step(before, expanded);
    }
    const frames: NotchFrame[] = [];
    for (let t = 0; t < ticks; t++) {
      scene.step(state, expanded);
      frames.push(scene.frame());
    }
    return frames;
  }

  /** Single block glyphs drawn in the right ear, with their x. */
  function ear(frame: NotchFrame, geometry: NotchGeometry): { text: string; x: number }[] {
    const ne = Math.round(frame.bounds.width / 2) - Math.round(geometry.notchWidth / 2) + geometry.notchWidth;
    return frame.primitives.flatMap(p => (p.kind === 'text' && p.face === 'block' && p.x > ne ? [{ text: p.text, x: p.x }] : []));
  }

  for (const [geometryName, geometry] of Object.entries(GEOMETRIES)) {
    for (const expanded of [false, true]) {
      it(`draws every phase within the window: ${geometryName} notch, ${expanded ? 'expanded' : 'collapsed'}`, () => {
        const frames = flare(geometry, flaring(), expanded);
        for (const frame of frames) {
          expect(frame.primitives.filter(p => outside(frame, p))).toEqual([]);
        }
        if (!expanded) {
          let lowest = 0;
          for (const p of frames.flatMap(f => f.primitives)) {
            if (p.kind === 'pixels') {
              for (let i = 1; i < p.points.length; i += 2) {
                lowest = Math.max(lowest, p.points[i] ?? 0);
              }
            }
          }
          // The jet and the bombs stay within the fall zone under the lip.
          expect(lowest).toBeLessThan(geometry.notchHeight + 6 + 16);
        }
      });
    }
  }

  it('flares up over the menu bar: fire in both ears, above the lip, during the blast', () => {
    const geometry = GEOMETRIES['real'] ?? DEFAULT_GEOMETRY;
    const frame = flare(geometry, flaring(), false, 7).at(-1);
    const cx = Math.round((frame?.bounds.width ?? 0) / 2);
    const fire = (frame?.primitives ?? []).flatMap(p => (p.kind === 'pixels' && ['glow', 'lava', 'ember', 'magma'].includes(p.tone) ? pairs(p.points) : []));
    const high = fire.filter(([, y]) => y < geometry.notchHeight - 6);
    expect(high.some(([x]) => x < cx - geometry.notchWidth / 2)).toBe(true);
    expect(high.some(([x]) => x > cx + geometry.notchWidth / 2)).toBe(true);
  });

  it('draws nothing inside a real notch through the whole flare', () => {
    for (const geometry of [GEOMETRIES['real'], GEOMETRIES['wide']]) {
      const g = geometry ?? DEFAULT_GEOMETRY;
      for (const frame of flare(g, flaring(), false)) {
        const nx = Math.round(frame.bounds.width / 2) - Math.round(g.notchWidth / 2);
        const inside = (x: number, y: number): boolean => x >= nx && x < nx + g.notchWidth && y < g.notchHeight;
        const stray = frame.primitives.filter(p => {
          if (p.tone === 'void') {
            return false;
          }
          if (p.kind === 'pixels') {
            return pairs(p.points).some(([x, y]) => inside(x, y));
          }
          return p.kind === 'rect' ? p.x < nx + g.notchWidth && p.x + p.w > nx && p.y < g.notchHeight : inside(p.x, p.y);
        });
        expect(stray).toEqual([]);
      }
    }
  });

  it('says IGNITED in the right ear, then types a name that fits', () => {
    const frames = flare(DEFAULT_GEOMETRY, flaring('Auth api'), false);
    const words = frames.map(f => ear(f, DEFAULT_GEOMETRY).map(g => g.text).join(''));
    expect(words.at(2)).toBe('');
    expect(words.at(8)).toBe('IGNITED');
    const typing = words.slice(13, 20);
    expect(typing.some(w => w.length > 0 && w.length < 'AUTHAPI'.length)).toBe(true);
    expect(words.at(30)).toBe('AUTHAPI');
    // Held, then gone after the 2.5 s hold.
    expect(words.at(50)).toBe('AUTHAPI');
    expect(flare(DEFAULT_GEOMETRY, flaring('Auth api'), false, 70).at(-1) && ear(flare(DEFAULT_GEOMETRY, flaring('Auth api'), false, 70).at(-1) as NotchFrame, DEFAULT_GEOMETRY)).toEqual([]);
  });

  it('scrolls a name wider than the ear as a marquee, inside the ear', () => {
    const frames = flare(DEFAULT_GEOMETRY, flaring('Checkout v2'), false).slice(16, 50);
    const ne = Math.round((frames[0]?.bounds.width ?? 0) / 2) - Math.round(DEFAULT_GEOMETRY.notchWidth / 2) + DEFAULT_GEOMETRY.notchWidth;
    const firsts = new Set<number>();
    for (const frame of frames) {
      const glyphs = ear(frame, DEFAULT_GEOMETRY);
      for (const g of glyphs) {
        expect(g.x).toBeGreaterThanOrEqual(ne + 5);
        expect(g.x + (g.text === 'K' ? 10 : 6)).toBeLessThanOrEqual(ne + 5 + 86);
      }
      if (glyphs[0] !== undefined) {
        firsts.add(glyphs[0].x);
      }
    }
    expect(firsts.size).toBeGreaterThan(3);
  });

  it('turns the expanded ticker into an IGNITED banner with the doc and pipeline, and types the name in hot', () => {
    const frames = flare(DEFAULT_GEOMETRY, flaring('Auth api'), true);
    const row = frames.slice(10, 40).flatMap(texts);
    expect(row).toContain('IGNITED');
    expect(row).toContain('· forge-std');
    const names = frames.slice(15, 24).flatMap(f => f.primitives).filter(p => p.kind === 'text' && p.face === 'mono' && p.size === 10 && 'Auth api'.startsWith(p.text));
    expect(names.some(p => p.kind === 'text' && p.text.length < 'Auth api'.length && p.tone === 'glow')).toBe(true);
    // Settled, the ticker is back.
    const settled = flare(DEFAULT_GEOMETRY, flaring('Auth api'), true, 62).at(-1);
    expect(texts(settled as NotchFrame)).not.toContain('IGNITED');
  });

  it('plays a queued start after the first reaches its queue point, and the ear shows the newest name', () => {
    const state: NotchViewState = { ...flaring('Auth api'), ignites: [ignite('Auth api'), ignite('Billing', { runId: 'b', ageMs: -1200, queued: true })] };
    const words = flare(DEFAULT_GEOMETRY, state, false).map(f => ear(f, DEFAULT_GEOMETRY).map(g => g.text).join(''));
    expect(words.at(10)).toBe('IGNITED');
    // The queued flare starts at its blast: IGNITED again at once, then its own name.
    expect(words.slice(15, 20)).toContain('IGNITED');
    expect(words.at(40)).toBe('BILLING');
  });

  it('plays the flare for a run beyond the 3 shown: no column, the ear still says IGNITED', () => {
    const state: NotchViewState = { ...flaring(), ignites: [ignite('Late one', { runId: 'beyond' })], overflow: 1 };
    const words = flare(DEFAULT_GEOMETRY, state, false).map(f => ear(f, DEFAULT_GEOMETRY).map(g => g.text).join(''));
    expect(words.at(8)).toBe('IGNITED');
    expect(words.at(55)).toBe('+1');
  });

  it('under reduced motion: one flash of the lip, then the settled state with the name held', () => {
    const scene = new NotchScene(DEFAULT_GEOMETRY, seededRandom(4), { reducedMotion: true });
    const state = flaring('Auth api');
    scene.step({ ...state, ignites: [] }, false);
    const quiet = scene.frame();
    scene.step(state, false);
    expect(scene.holding).toBe(true);
    const flash = scene.frame();
    const hot = (f: NotchFrame): number => f.primitives.filter(p => p.kind === 'pixels' && p.tone === 'glow').reduce((n, p) => n + (p.kind === 'pixels' ? p.points.length : 0), 0);
    expect(hot(flash)).toBeGreaterThan(hot(quiet));
    expect(ear(flash, DEFAULT_GEOMETRY).map(g => g.text).join('')).toBe('AUTHAPI');
    let holding = 0;
    for (let t = 0; t < 120; t++) {
      scene.step(state, false);
      holding += scene.holding ? 1 : 0;
    }
    expect(holding).toBeLessThan(6);
    // Still held while the state lists the ignite, gone once it doesn't.
    expect(ear(scene.frame(), DEFAULT_GEOMETRY).map(g => g.text).join('')).toBe('AUTHAPI');
    scene.step({ ...state, ignites: [] }, false);
    expect(ear(scene.frame(), DEFAULT_GEOMETRY)).toEqual([]);
  });
});

function pairs(points: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < points.length; i += 2) {
    out.push([points[i] ?? 0, points[i + 1] ?? 0]);
  }
  return out;
}
