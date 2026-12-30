// parent-baseline on its own: no git, no engine, runs and refs as plain records.
import type { Refs, RepoBinding, Run } from '@limnos/engine';
import { describe, expect, it } from 'vitest';
import { ParentBaseline } from './parent-baseline.js';
import type { ChildPr } from './parent-baseline.js';

function binding(name: string, runId: string, baseSha = 'base0'): RepoBinding {
  return { name, path: `/src/${name}`, base: 'main', baseSha, worktree: `/runs/${runId}/${name}`, branch: `limnos/${runId}/run` };
}

function run(id: string, repos: readonly RepoBinding[], extra: Partial<Run> = {}): Run {
  return {
    formatVersion: 4,
    id,
    pipeline: 'p',
    pipelineFile: '/p.yaml',
    inputs: {},
    repos: Object.fromEntries(repos.map(repo => [repo.name, repo])),
    extraContext: [],
    status: 'succeeded',
    startedAt: '2026-12-30T00:00:00.000Z',
    costUsd: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    warnings: [],
    ...extra,
  };
}

/** Refs of one repo with these slice keys, each slice's SHA `<run>-<key>`. */
function refs(runId: string, repo: string, keys: readonly string[]): Refs {
  return {
    [repo]: {
      branch: `limnos/${runId}/run`,
      sha: `${runId}-run`,
      slices: Object.fromEntries(keys.map(key => [key, { branch: `limnos/${runId}/${key}`, sha: `${runId}-${key}` }])),
    },
  };
}

/** The child's slice PRs of a repo as pr-review makes them: slice n against slice n−1's head. */
function slicePrs(runId: string, repo: string, keys: readonly string[]): ChildPr[] {
  return keys.map((key, i) => ({
    id: `${repo}:${Number(key.split('-')[0])}`,
    repo,
    sliceKey: key,
    baseBranch: i === 0 ? 'main' : `limnos/${runId}/${keys[i - 1] ?? ''}`,
    baseSha: i === 0 ? 'base0' : `${runId}-${keys[i - 1] ?? ''}`,
  }));
}

const planner = new ParentBaseline();

describe('parent-baseline', () => {
  it('matches a patched stack slice by slice to the parent\'s heads', () => {
    const keys = ['01-model', '02-api', '03-ui'];
    const parent = { run: run('p', [binding('a', 'p')]), refs: refs('p', 'a', keys) };
    const child = { run: run('c', [binding('a', 'c')], { parent: 'p', mode: 'patch' }), refs: refs('c', 'a', keys) };
    const plan = planner.plan(child, slicePrs('c', 'a', keys), parent);
    expect(plan.parentRunId).toBe('p');
    expect([...plan.prs].map(([id, pr]) => [id, pr.relation, pr.baseSha, pr.parentRef?.branch])).toEqual([
      ['a:1', 'matched', 'p-01-model', 'limnos/p/01-model'],
      ['a:2', 'matched', 'p-02-api', 'limnos/p/02-api'],
      ['a:3', 'matched', 'p-03-ui', 'limnos/p/03-ui'],
    ]);
    expect(plan.dropped).toEqual([]);
  });

  it('matches a reforged slice list by slice id: a new slice keeps its base, a shifted one still matches, a gone one is dropped', () => {
    const parent = { run: run('p', [binding('a', 'p')]), refs: refs('p', 'a', ['01-model', '02-api', '03-ui']) };
    // The reforge dropped `api`, put a new `auth` first and shifted `model` and `ui` by one.
    const keys = ['01-auth', '02-model', '03-ui'];
    const child = { run: run('c', [binding('a', 'c')], { parent: 'p', mode: 'reforge' }), refs: refs('c', 'a', keys) };
    const plan = planner.plan(child, slicePrs('c', 'a', keys), parent);
    expect(plan.prs.get('a:1')).toEqual({ relation: 'new', baseBranch: 'main', baseSha: 'base0' });
    expect(plan.prs.get('a:2')).toMatchObject({ relation: 'matched', baseSha: 'p-01-model', parentRef: { runId: 'p', branch: 'limnos/p/01-model', sha: 'p-01-model' } });
    expect(plan.prs.get('a:3')).toMatchObject({ relation: 'matched', baseSha: 'p-03-ui' });
    expect(plan.dropped).toEqual([{ repo: 'a', sliceKey: '02-api', sliceId: 'api', index: 2, parentPr: 'a:2' }]);
  });

  it('matches a repo without slices against the parent\'s run branch, one PR per repo', () => {
    const parent = { run: run('p', [binding('a', 'p'), binding('b', 'p')]), refs: { ...refs('p', 'a', []), b: { branch: 'limnos/p/run', sha: 'p-b', slices: {} } } };
    const child = { run: run('c', [binding('a', 'c'), binding('b', 'c')], { parent: 'p' }), refs: undefined };
    const prs: ChildPr[] = [
      { id: 'a', repo: 'a', baseBranch: 'main', baseSha: 'base0' },
      { id: 'b', repo: 'b', baseBranch: 'main', baseSha: 'base0' },
    ];
    const plan = planner.plan(child, prs, parent);
    expect(plan.prs.get('a')).toMatchObject({ relation: 'matched', baseBranch: 'limnos/p/run', baseSha: 'p-run' });
    expect(plan.prs.get('b')).toMatchObject({ relation: 'matched', baseSha: 'p-b' });
    expect(plan.dropped).toEqual([]);
  });

  it('warns on a base mismatch per repo, and still plans the diff', () => {
    const parent = { run: run('p', [binding('a', 'p', 'old')]), refs: refs('p', 'a', []) };
    const child = { run: run('c', [binding('a', 'c', 'new')], { parent: 'p' }), refs: refs('c', 'a', []) };
    const plan = planner.plan(child, [{ id: 'a', repo: 'a', baseBranch: 'main', baseSha: 'new' }], parent);
    expect(plan.prs.get('a')).toMatchObject({ relation: 'matched', baseSha: 'p-run', baseMismatch: { childBaseSha: 'new', parentBaseSha: 'old' } });
  });

  it('lists nothing as dropped while the child still runs', () => {
    const parent = { run: run('p', [binding('a', 'p')]), refs: refs('p', 'a', ['01-model', '02-api']) };
    const child = { run: run('c', [binding('a', 'c')], { parent: 'p', status: 'running' }), refs: refs('c', 'a', ['01-model']) };
    expect(planner.plan(child, slicePrs('c', 'a', ['01-model']), parent).dropped).toEqual([]);
  });

  it('marks a repo the parent didn\'t have as new', () => {
    const parent = { run: run('p', [binding('a', 'p')]), refs: refs('p', 'a', []) };
    const child = { run: run('c', [binding('a', 'c'), binding('b', 'c')], { parent: 'p' }), refs: undefined };
    const plan = planner.plan(child, [{ id: 'b', repo: 'b', baseBranch: 'main', baseSha: 'base0' }], parent);
    expect(plan.prs.get('b')).toEqual({ relation: 'new', baseBranch: 'main', baseSha: 'base0' });
  });
});
