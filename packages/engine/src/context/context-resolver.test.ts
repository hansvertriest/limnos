import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExecutionScope } from '../execution/execution-scope.js';
import type { ContextSource } from '../schema/pipeline-schema.js';
import { ContextResolver } from './context-resolver.js';
import type { ContextStore } from './context-resolver.js';

let dir: string;
let written: Record<string, string>;
let resolver: ContextResolver;
let scope: ExecutionScope;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-ctx-'));
  const worktree = join(dir, 'workspace/backend');
  await mkdir(join(worktree, 'src/nested'), { recursive: true });
  await mkdir(join(worktree, '.git'), { recursive: true });
  await writeFile(join(worktree, 'README.md'), '');
  await writeFile(join(worktree, 'src/b.ts'), '');
  await writeFile(join(worktree, 'src/nested/a.ts'), '');
  written = {};
  const store: ContextStore = {
    writeContextFile: (_id, node, name, content) => {
      const path = `/runs/r1/steps/${node}/context/${name}`;
      written[path] = content;
      return Promise.resolve(path);
    },
    snapshotFile: (_id, file) => `/runs/r1/pipeline/${file}`,
  };
  resolver = new ContextResolver(store);
  scope = {
    runId: 'r1',
    workspace: join(dir, 'workspace'),
    repos: { backend: { name: 'backend', path: '/src', base: 'main', baseSha: 'abc', worktree, branch: 'limnos/r1/run' } },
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
    const bundle = await resolver.resolve(sources, { scope, node: 'impl' });
    const worktree = scope.repos['backend']?.worktree ?? '';
    expect(bundle).toEqual([
      { label: 'input scope', path: '/runs/r1/inputs/scope.md' },
      { label: 'input note', path: '/runs/r1/steps/impl/context/input-note.txt' },
      { label: 'step plan output plan', path: '/runs/r1/steps/plan/out/plan.md' },
      { label: 'step plan output plan', path: '/runs/r1/steps/plan/out/plan.md' },
      { label: 'step plan output summary', path: '/runs/r1/steps/plan/out/summary.md' },
      { label: 'file context/style.md', path: '/runs/r1/pipeline/context/style.md' },
      { label: 'repo backend: README.md', path: join(worktree, 'README.md') },
      { label: 'repo backend: src/b.ts', path: join(worktree, 'src/b.ts') },
      { label: 'repo backend: src/nested/a.ts', path: join(worktree, 'src/nested/a.ts') },
    ]);
    expect(written).toEqual({ '/runs/r1/steps/impl/context/input-note.txt': 'hi' });
  });

  it('rejects slice sources until stacks land', async () => {
    await expect(resolver.resolve([{ source: 'slice', slice: 'current' }], { scope, node: 'impl' })).rejects.toThrow(/stacks/);
  });
});
