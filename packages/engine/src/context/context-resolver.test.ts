import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExecutionScope } from '../execution/execution-scope.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { ExtraContextTarget } from '../run/extra-context.js';
import type { ContextSource } from '../schema/pipeline-schema.js';
import { ContextResolver } from './context-resolver.js';
import type { ContextStore } from './context-resolver.js';

let dir: string;
let written: Record<string, string>;
let runFiles: Record<string, string>;
let resolver: ContextResolver;
let scope: ExecutionScope;

/** plan (agent) → impl (agent) → build (stack: implement agent, verify command) → report (agent). */
const pipeline = {
  steps: [
    { kind: 'agent', id: 'plan' },
    { kind: 'agent', id: 'impl' },
    { kind: 'stack', id: 'build', foreach: { slices: { step: 'plan', output: 'slices' } }, steps: [{ kind: 'agent', id: 'implement' }, { kind: 'command', id: 'verify' }] },
    { kind: 'agent', id: 'report' },
  ],
  inputs: {},
} as unknown as Pick<Pipeline, 'steps' | 'inputs'>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-ctx-'));
  const worktree = join(dir, 'workspace/backend');
  await mkdir(join(worktree, 'src/nested'), { recursive: true });
  await mkdir(join(worktree, '.git'), { recursive: true });
  await writeFile(join(worktree, 'README.md'), '');
  await writeFile(join(worktree, 'src/b.ts'), '');
  await writeFile(join(worktree, 'src/nested/a.ts'), '');
  written = {};
  runFiles = {};
  const store: ContextStore = {
    writeContextFile: (_id, node, name, content) => {
      const path = `/runs/r1/steps/${node}/context/${name}`;
      written[path] = content;
      return Promise.resolve(path);
    },
    snapshotFile: (_id, file) => `/runs/r1/pipeline/${file}`,
    readRunFile: (_id, path) => Promise.resolve(runFiles[path]),
  };
  resolver = new ContextResolver(store);
  scope = {
    runId: 'r1',
    workspace: join(dir, 'workspace'),
    repos: { backend: { name: 'backend', path: '/src', base: 'main', baseSha: 'abc', worktree, branch: 'limnos/r1/run' } },
    nodeRepos: ['backend'],
    inputs: { scope: { type: 'file', source: '/doc.md', path: '/runs/r1/inputs/scope.md' }, note: { type: 'text', value: 'hi' } },
    outputs: { plan: { plan: '/runs/r1/steps/plan/out/plan.md', summary: '/runs/r1/steps/plan/out/summary.md' } },
    outputDir: '/runs/r1/steps/impl/out',
  };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('ContextResolver', () => {
  it('turns every source into labelled paths, in source order', async () => {
    const sources: ContextSource[] = [
      { source: 'input', input: 'scope' },
      { source: 'input', input: 'note' },
      { source: 'step', step: 'plan', output: 'plan' },
      { source: 'step', step: 'plan' },
      { source: 'file', file: 'context/style.md' },
      { source: 'repo', repo: 'backend', paths: ['src/**/*.ts', 'README.md'] },
    ];
    const bundle = await resolver.resolve(sources, { pipeline, scope, node: 'impl' });
    const worktree = scope.repos['backend']?.worktree ?? '';
    expect(bundle).toEqual([
      { label: 'input scope', path: '/runs/r1/inputs/scope.md', origin: 'declared' },
      { label: 'input note', path: '/runs/r1/steps/impl/context/input-note.txt', origin: 'declared' },
      { label: 'step plan output plan', path: '/runs/r1/steps/plan/out/plan.md', origin: 'declared' },
      { label: 'step plan output plan', path: '/runs/r1/steps/plan/out/plan.md', origin: 'declared' },
      { label: 'step plan output summary', path: '/runs/r1/steps/plan/out/summary.md', origin: 'declared' },
      { label: 'file context/style.md', path: '/runs/r1/pipeline/context/style.md', origin: 'declared' },
      { label: 'repo backend: README.md', path: join(worktree, 'README.md'), origin: 'declared' },
      { label: 'repo backend: src/b.ts', path: join(worktree, 'src/b.ts'), origin: 'declared' },
      { label: 'repo backend: src/nested/a.ts', path: join(worktree, 'src/nested/a.ts'), origin: 'declared' },
    ]);
    expect(written).toEqual({ '/runs/r1/steps/impl/context/input-note.txt': 'hi' });
  });

  it('appends the scope\'s extra context after the declared sources, a run\'s note once, and nothing without it', async () => {
    const extraContext = [
      { kind: 'text' as const, addedBy: 'r0', note: 'a', path: '/runs/r1/extra-context/r0/note.md' },
      { kind: 'file' as const, addedBy: 'r1', source: '/p/notes.md', path: '/runs/r1/extra-context/r1/notes.md' },
      { kind: 'text' as const, addedBy: 'r1', note: 'b', path: '/runs/r1/extra-context/r1/note.md' },
      { kind: 'text' as const, addedBy: 'r1', note: 'c', path: '/runs/r1/extra-context/r1/note.md' },
    ];
    const sources: ContextSource[] = [{ source: 'input', input: 'scope' }];
    const bundle = await resolver.resolve(sources, { pipeline, scope: { ...scope, extraContext }, node: 'impl' });
    expect(bundle).toEqual([
      { label: 'input scope', path: '/runs/r1/inputs/scope.md', origin: 'declared' },
      { label: 'Additional context from the user for rerun r0', path: '/runs/r1/extra-context/r0/note.md', origin: 'extra-context' },
      { label: 'Additional context from the user for rerun r1: notes.md', path: '/runs/r1/extra-context/r1/notes.md', origin: 'extra-context' },
      { label: 'Additional context from the user for rerun r1', path: '/runs/r1/extra-context/r1/note.md', origin: 'extra-context' },
    ]);
    expect(await resolver.resolve(sources, { pipeline, scope, node: 'impl' })).toHaveLength(1);
  });

  it('appends a patched node\'s previous outputs last, by name', async () => {
    const extraContext = [{ kind: 'text' as const, addedBy: 'r1', note: 'a', path: '/runs/r1/extra-context/r1/note.md' }];
    const sources: ContextSource[] = [{ source: 'input', input: 'scope' }];
    const bundle = await resolver.resolve(sources, { pipeline, scope: { ...scope, extraContext }, node: 'impl', previousOutputs: { summary: '/o/summary.md', plan: '/o/plan.md' } });
    expect(bundle.slice(1)).toEqual([
      { label: 'Additional context from the user for rerun r1', path: '/runs/r1/extra-context/r1/note.md', origin: 'extra-context' },
      { label: 'Your previous output plan', path: '/o/plan.md', origin: 'previous-output' },
      { label: 'Your previous output summary', path: '/o/summary.md', origin: 'previous-output' },
    ]);
  });

  describe('repo context', () => {
    const withRepoContext = {
      ...pipeline,
      inputs: {
        scope: { name: 'scope', type: 'file', required: true },
        frontend: { name: 'frontend', type: 'git', base: 'main', context: ['context/repos/frontend/AGENTS.md'] },
        backend: { name: 'backend', type: 'git', base: 'main', context: ['context/repos/backend/AGENTS.md', 'context/api-style.md'] },
        docs: { name: 'docs', type: 'git', base: 'main', context: [] },
      },
    } as unknown as Pick<Pipeline, 'steps' | 'inputs'>;
    const frontend = { label: 'Context for repo frontend: AGENTS.md', path: '/runs/r1/pipeline/context/repos/frontend/AGENTS.md', origin: 'repo-context' };
    const backend = [
      { label: 'Context for repo backend: AGENTS.md', path: '/runs/r1/pipeline/context/repos/backend/AGENTS.md', origin: 'repo-context' },
      { label: 'Context for repo backend: api-style.md', path: '/runs/r1/pipeline/context/api-style.md', origin: 'repo-context' },
    ];

    it('gives a node the context of its repos first, in input order, from the pipeline snapshot', async () => {
      const bundle = await resolver.resolve([{ source: 'input', input: 'scope' }], { pipeline: withRepoContext, scope: { ...scope, nodeRepos: ['backend', 'frontend', 'docs'] }, node: 'impl' });
      expect(bundle).toEqual([frontend, ...backend, { label: 'input scope', path: '/runs/r1/inputs/scope.md', origin: 'declared' }]);
    });

    it('gives a slice\'s node only the repos in its scope', async () => {
      const bundle = await resolver.resolve([], { pipeline: withRepoContext, scope: { ...scope, nodeRepos: ['backend'] }, node: 'build/01-api/implement' });
      expect(bundle).toEqual(backend);
    });

    it('orders repo context → declared → extra context → previous outputs', async () => {
      const extraContext = [{ kind: 'text' as const, addedBy: 'r1', note: 'a', path: '/runs/r1/extra-context/r1/note.md' }];
      const bundle = await resolver.resolve([{ source: 'input', input: 'scope' }], { pipeline: withRepoContext, scope: { ...scope, nodeRepos: ['frontend'], extraContext }, node: 'impl', previousOutputs: { plan: '/o/plan.md' } });
      expect(bundle.map(entry => entry.origin)).toEqual(['repo-context', 'declared', 'extra-context', 'previous-output']);
    });

    it('gives a file the step also declares once, at its declared place', async () => {
      const bundle = await resolver.resolve([{ source: 'input', input: 'scope' }, { source: 'file', file: 'context/repos/backend/AGENTS.md' }], { pipeline: withRepoContext, scope: { ...scope, nodeRepos: ['backend'] }, node: 'impl' });
      expect(bundle).toEqual([
        backend[1],
        { label: 'input scope', path: '/runs/r1/inputs/scope.md', origin: 'declared' },
        { label: 'file context/repos/backend/AGENTS.md', path: '/runs/r1/pipeline/context/repos/backend/AGENTS.md', origin: 'declared' },
      ]);
    });
  });

  it('rejects slice sources outside a stack', async () => {
    await expect(resolver.resolve([{ source: 'slice', slice: 'current' }], { pipeline, scope, node: 'impl' })).rejects.toThrow(/inside a stack/);
    await expect(resolver.resolve([{ source: 'slices', slices: 'all' }], { pipeline, scope, node: 'impl' })).rejects.toThrow(/inside a stack/);
  });

  describe('inside a stack', () => {
    const slice = { id: 'auth-api', title: 'Auth API', description: 'Build it.', repos: ['backend'] };
    const node = 'build/02-auth-api/implement';
    const sliced = (): ExecutionScope => ({
      ...scope,
      // A stack's aggregated outputs are lists across slices.
      outputs: { ...scope.outputs, build: { summary: ['/s1.md', '/s2.md'] } },
      slice: {
        slice,
        position: { index: 2, total: 3, id: 'auth-api' },
        slices: [{ id: 'model', title: 'Model', description: '' }, slice, { id: 'ui', title: 'UI', description: '' }],
        branch: 'limnos/r1/02-auth-api',
        slicesFile: '/runs/r1/steps/slice/out/slices.json',
        previous: [{ implement: { summary: '/runs/r1/steps/build/01-model/implement/out/summary.md' }, verify: {} }],
      },
    });

    it('writes the current slice with its position as context/slice.json', async () => {
      const bundle = await resolver.resolve([{ source: 'slice', slice: 'current' }], { pipeline, scope: sliced(), node });
      const path = `/runs/r1/steps/${node}/context/slice.json`;
      expect(bundle).toEqual([{ label: 'slice 2 of 3: Auth API', path, origin: 'declared' }]);
      expect(JSON.parse(written[path] ?? '')).toEqual({ ...slice, index: 2, total: 3, key: '02-auth-api', branch: 'limnos/r1/02-auth-api' });
    });

    it('lists the same sub-step\'s output from every earlier slice, and the slice list', async () => {
      const bundle = await resolver.resolve([
        { source: 'slice', slice: 'previous', output: 'summary' },
        { source: 'slices', slices: 'all' },
      ], { pipeline, scope: sliced(), node });
      expect(bundle).toEqual([
        { label: 'slice 1 implement output summary', path: '/runs/r1/steps/build/01-model/implement/out/summary.md', origin: 'declared' },
        { label: 'all slices', path: '/runs/r1/steps/slice/out/slices.json', origin: 'declared' },
      ]);
      const first = { ...sliced(), slice: { ...sliced().slice!, previous: [] } };
      expect(await resolver.resolve([{ source: 'slice', slice: 'previous', output: 'summary' }], { pipeline, scope: first, node })).toEqual([]);
      await expect(resolver.resolve([{ source: 'slice', slice: 'previous', output: 'summary' }], { pipeline, scope: sliced(), node: 'build/02-auth-api/verify' }))
        .rejects.toThrow(/slice 1 has no output `summary` of `verify`/);
    });

    it('gives each node only its own and earlier targeted entries, labelled by how they relate to it', async () => {
      const text = (n: number, target?: ExtraContextTarget) => ({ kind: 'text' as const, addedBy: 'r2', note: `t${n}`, path: `/x/note-${n}.md`, ...target !== undefined ? { target } : {} });
      const extraContext = [
        text(1, { step: 'build', slice: 'ui' }),
        text(2, { step: 'build', slice: 'auth-api' }),
        text(3, { step: 'build', slice: 'model' }),
        text(4),
        text(5, { step: 'impl' }),
        { kind: 'file' as const, addedBy: 'r2', source: '/p/r.md', path: '/x/r.md', target: { step: 'build', slice: 'model', subStep: 'implement' } },
        text(6, { step: 'build', slice: 'auth-api', subStep: 'verify' }),
        text(7, { step: 'report' }),
        text(8, { step: 'build' }),
      ];
      const bundle = await resolver.resolve([], { pipeline, scope: { ...sliced(), extraContext }, node });
      expect(bundle).toEqual([
        { label: 'Additional context from the user for rerun r2', path: '/x/note-4.md', origin: 'extra-context' },
        { label: 'Additional context from the user for this step (build:auth-api), rerun r2', path: '/x/note-2.md', origin: 'extra-context' },
        { label: 'Additional context from the user for this step (build), rerun r2', path: '/x/note-8.md', origin: 'extra-context' },
        { label: 'Fixed in the previous PR: build:model (Model), rerun r2', path: '/x/note-3.md', origin: 'extra-context' },
        { label: 'Fixed in an earlier step: impl, rerun r2', path: '/x/note-5.md', origin: 'extra-context' },
        { label: 'Fixed in the previous PR: build:model/implement (Model), rerun r2: r.md', path: '/x/r.md', origin: 'extra-context' },
      ]);
      // After the stack: every slice is an earlier step, not "the previous PR".
      const after = await resolver.resolve([], { pipeline, scope: { ...scope, extraContext }, node: 'report' });
      expect(after.map(e => e.label)).toEqual([
        'Additional context from the user for rerun r2',
        'Additional context from the user for this step (report), rerun r2',
        'Fixed in an earlier step: build:ui, rerun r2',
        'Fixed in an earlier step: build:auth-api, rerun r2',
        'Fixed in an earlier step: build:model, rerun r2',
        'Fixed in an earlier step: impl, rerun r2',
        'Fixed in an earlier step: build:model/implement, rerun r2: r.md',
        'Fixed in an earlier step: build:auth-api/verify, rerun r2',
        'Fixed in an earlier step: build, rerun r2',
      ]);
    });

    it('after a stack, leaves out an entry for a slice its slice list no longer has', async () => {
      runFiles['/runs/r1/steps/plan/out/slices.json'] = JSON.stringify({ slices: [{ id: 'model', title: 'Model', description: '' }, { id: 'ui', title: 'UI', description: '' }] });
      const text = (n: number, target?: ExtraContextTarget) => ({ kind: 'text' as const, addedBy: 'r2', note: `t${n}`, path: `/x/note-${n}.md`, ...target !== undefined ? { target } : {} });
      const extraContext = [
        text(1, { step: 'build', slice: 'ui' }),
        text(2, { step: 'build', slice: 'auth-api' }),
        text(3, { step: 'build', slice: 'auth-api', subStep: 'implement' }),
        text(4, { step: 'build' }),
      ];
      const outputs = { ...scope.outputs, plan: { ...scope.outputs['plan'], slices: '/runs/r1/steps/plan/out/slices.json' } };
      const after = await resolver.resolve([], { pipeline, scope: { ...scope, outputs, extraContext }, node: 'report' });
      expect(after.map(e => e.label)).toEqual([
        'Fixed in an earlier step: build:ui, rerun r2',
        'Fixed in an earlier step: build, rerun r2',
      ]);
    });

    it('gives a stack\'s output after the stack as the list across slices', async () => {
      const bundle = await resolver.resolve([{ source: 'step', step: 'build', output: 'summary' }], { pipeline, scope: sliced(), node: 'report' });
      expect(bundle).toEqual([
        { label: 'step build output summary (1 of 2)', path: '/s1.md', origin: 'declared' },
        { label: 'step build output summary (2 of 2)', path: '/s2.md', origin: 'declared' },
      ]);
    });
  });
});
