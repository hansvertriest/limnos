import type { Engine, RepoBinding, RepoRefs, Refs, Run } from '@limnos/engine';
import { describe, expect, it } from 'vitest';
import { PrBaseSelector } from './pr-base-selector.js';

const binding = (name: string): RepoBinding => ({ name, path: `/repos/${name}`, base: 'main', baseSha: 'base0', worktree: `/w/${name}`, branch: 'limnos/r2/run' });

const run = (overrides: Partial<Run> = {}): Run => ({ id: 'r2', status: 'succeeded', repos: { a: binding('a') }, ...overrides }) as unknown as Run;

const repoRefs = (sha: string, slices: Record<string, string> = {}, prefix = 'r1'): RepoRefs => ({
  branch: `limnos/${prefix}/run`,
  sha,
  slices: Object.fromEntries(Object.entries(slices).map(([key, slice]) => [key, { branch: `limnos/${prefix}/${key}`, sha: slice }])),
});

/** An engine that knows the parent `r1` with these refs (none: its record is gone). */
function engineWith(parentRefs: Refs | undefined, record = true): Pick<Engine, 'getRun' | 'getRefs'> {
  return {
    getRun: (id: string) => Promise.resolve(id === 'r1' && record ? { run: run({ id: 'r1' }), steps: [] } : undefined),
    getRefs: ((id: string) => Promise.resolve(id === 'r1' ? parentRefs : undefined)) as Engine['getRefs'],
  };
}

const exists = (): Promise<boolean> => Promise.resolve(true);

describe('the base offer', () => {
  it('offers parent for a patch rerun, and defaults to it', async () => {
    const bases = await new PrBaseSelector(engineWith({ a: repoRefs('p') })).forRun(run({ parent: 'r1', mode: 'patch' }));
    expect(bases.offer).toEqual({ offered: true, default: 'parent', parent: { id: 'r1', mode: 'patch' } });
    expect(bases.choose(undefined)).toEqual({ ok: true, base: 'parent' });
    expect(bases.choose('run')).toEqual({ ok: true, base: 'run' });
  });

  it('offers parent for a reforge rerun, but defaults to the run base', async () => {
    const bases = await new PrBaseSelector(engineWith({ a: repoRefs('p') })).forRun(run({ parent: 'r1' }));
    expect(bases.offer).toEqual({ offered: true, default: 'run', parent: { id: 'r1', mode: 'reforge' } });
    expect(bases.choose(undefined)).toEqual({ ok: true, base: 'run' });
    expect(bases.choose('parent')).toEqual({ ok: true, base: 'parent' });
  });

  it('offers nothing to a run without a parent, and refuses parent', async () => {
    const bases = await new PrBaseSelector(engineWith(undefined)).forRun(run());
    expect(bases.offer).toEqual({ offered: false, default: 'run' });
    expect(bases.choose('parent')).toMatchObject({ ok: false, message: expect.stringMatching(/no parent/) as unknown });
  });

  it('offers nothing when the parent\'s record or refs can\'t be read', async () => {
    for (const engine of [engineWith({ a: repoRefs('p') }, false), engineWith(undefined)]) {
      const bases = await new PrBaseSelector(engine).forRun(run({ parent: 'r1', mode: 'patch' }));
      expect(bases.offer).toEqual({ offered: false, default: 'run', parent: { id: 'r1', mode: 'patch' } });
      expect(bases.choose(undefined)).toEqual({ ok: true, base: 'run' });
      expect(bases.choose('parent').ok).toBe(false);
    }
  });
});

describe('resolving a PR\'s base', () => {
  const own = repoRefs('h', { '01-model': 'h1', '02-api': 'h2' }, 'r2');

  it('keeps today\'s run base: the run\'s base commit, then the previous slice\'s head', async () => {
    const bases = await new PrBaseSelector(engineWith(undefined)).forRun(run());
    expect(await bases.resolve({ binding: binding('a'), refs: undefined }, 'run', exists)).toEqual({
      branch: 'main',
      resolved: { asked: 'run', used: 'run', sha: 'base0', label: 'vs main' },
    });
    expect((await bases.resolve({ binding: binding('a'), refs: own, slice: { key: '01-model', id: 'model' } }, 'run', exists)).resolved.sha).toBe('base0');
    expect(await bases.resolve({ binding: binding('a'), refs: own, slice: { key: '02-api', id: 'api' } }, 'run', exists)).toEqual({
      branch: 'limnos/r2/01-model',
      resolved: { asked: 'run', used: 'run', sha: 'h1', label: 'vs main' },
    });
  });

  it('compares a repo PR with the parent\'s run branch SHA, labelled by the rerun\'s mode', async () => {
    const parent = { a: repoRefs('p') };
    const patch = await new PrBaseSelector(engineWith(parent)).forRun(run({ parent: 'r1', mode: 'patch' }));
    expect(await patch.resolve({ binding: binding('a'), refs: repoRefs('h', {}, 'r2') }, 'parent', exists)).toEqual({
      branch: 'limnos/r1/run',
      resolved: { asked: 'parent', used: 'parent', sha: 'p', label: 'vs patch branch' },
    });
    const reforge = await new PrBaseSelector(engineWith(parent)).forRun(run({ parent: 'r1', mode: 'reforge' }));
    expect((await reforge.resolve({ binding: binding('a'), refs: undefined }, 'parent', exists)).resolved.label).toBe('vs parent run');
  });

  it('matches a slice PR to the parent\'s slice by id, even when the list was reordered', async () => {
    // The parent had api first; this run has model first.
    const bases = await new PrBaseSelector(engineWith({ a: repoRefs('p', { '01-api': 'pa', '02-model': 'pm' }) })).forRun(run({ parent: 'r1', mode: 'patch' }));
    const model = await bases.resolve({ binding: binding('a'), refs: own, slice: { key: '01-model', id: 'model' } }, 'parent', exists);
    const api = await bases.resolve({ binding: binding('a'), refs: own, slice: { key: '02-api', id: 'api' } }, 'parent', exists);
    expect([model.branch, model.resolved.sha]).toEqual(['limnos/r1/02-model', 'pm']);
    expect([api.branch, api.resolved.sha]).toEqual(['limnos/r1/01-api', 'pa']);
  });

  it('falls back to the run base for a new slice, a new repo and a parent commit that is gone', async () => {
    const bases = await new PrBaseSelector(engineWith({ a: repoRefs('p', { '01-model': 'pm' }) })).forRun(run({ parent: 'r1', mode: 'patch' }));
    expect((await bases.resolve({ binding: binding('a'), refs: own, slice: { key: '02-api', id: 'api' } }, 'parent', exists)).resolved).toEqual({
      asked: 'parent', used: 'run', sha: 'h1', label: 'vs main', fallback: 'new-slice',
    });
    expect((await bases.resolve({ binding: binding('b'), refs: undefined }, 'parent', exists)).resolved).toEqual({
      asked: 'parent', used: 'run', sha: 'base0', label: 'vs main', fallback: 'new-repo',
    });
    const gone = (sha: string): Promise<boolean> => Promise.resolve(sha !== 'pm');
    expect((await bases.resolve({ binding: binding('a'), refs: own, slice: { key: '01-model', id: 'model' } }, 'parent', gone)).resolved).toEqual({
      asked: 'parent', used: 'run', sha: 'base0', label: 'vs main', fallback: 'parent-gone',
    });
  });
});
