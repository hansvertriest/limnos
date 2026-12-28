// Previews reruns of `stack-demo` (planRerun) on two throwaway git repos and checks them against the
// real reruns. The slicer is a faked agent step that reads a `file:` context so edits can be detected.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineEvent } from '../events/engine-event.js';
import type { StepExecutor } from '../execution/step-executor.js';
import { gitCli } from '../git/git-client.js';
import type { GitClientFactory } from '../git/git-client.js';
import type { Run } from '../run/run.js';
import type { RerunRequest } from '../run/run-request.js';
import { git, tempRoot } from '../testing/temp-repos.js';
import type { TempRoot } from '../testing/temp-repos.js';
import { createEngine } from './engine.js';
import type { Engine, StartResult } from './engine.js';
import type { RerunPreview } from '../rerun/rerun-preview-result.js';

const fixtures = fileURLToPath(new URL('../../fixtures/project', import.meta.url));

const SLICES = [
  { id: 'model', title: 'Model', description: 'The data model.', repos: ['a'] },
  { id: 'api', title: 'API', description: 'Both repos.', dependsOn: ['model'] },
  { id: 'ui', title: 'UI', description: 'Only b.', repos: ['b'] },
];

let root: TempRoot;
let project: string;
let a: string;
let b: string;
let sliced: number;
/** The context bundle of every slicer call. */
let engine: Engine;

beforeEach(async () => {
  root = await tempRoot('limnos-rerun-');
  a = await root.repo('a');
  b = await root.repo('b');
  project = join(root.dir, 'project');
  await mkdir(join(project, 'pipelines'), { recursive: true });
  await mkdir(join(project, 'context'), { recursive: true });
  const yaml = await readFile(join(fixtures, 'pipelines/stack-demo.yaml'), 'utf8');
  const withInstructions = yaml.replace('    prompt: Slice the work.\n', '    instructions: context/slicer.md\n    prompt: Slice the work.\n');
  await writeFile(join(project, 'pipelines/stack-demo.yaml'), withInstructions.replace('    git: { commit: none }\n    outputs:\n      - { name: slices', '    git: { commit: none }\n    context:\n      - file: context/notes.md\n    outputs:\n      - { name: slices'));
  await writeFile(join(project, 'context/notes.md'), 'Slice small.\n');
  await writeFile(join(project, 'context/slicer.md'), 'Cut the work in slices.\n');
  sliced = 0;
  const slicer: StepExecutor = {
    async execute(invocation) {
      sliced++;
      await writeFile(join(invocation.outputDir, 'slices.json'), JSON.stringify({ slices: SLICES }));
      return { ok: true, finalMessage: 'sliced', durationMs: 1, costUsd: 0.25 };
    },
  };
  engine = createEngine({ projectRoot: project, runsDir: join(root.dir, 'runs'), overrides: { executors: { agent: slicer } } });
  slicerExecutor = slicer;
});

let slicerExecutor: StepExecutor;

afterEach(async () => {
  await root.remove();
});

async function finish(result: StartResult): Promise<{ run: Run; events: EngineEvent[] }> {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  const events: EngineEvent[] = [];
  result.handle.subscribe(event => events.push(event));
  return { run: await result.handle.done, events };
}

async function parentRun(): Promise<Run> {
  const { run } = await finish(await engine.startRun({ pipeline: 'pipelines/stack-demo.yaml', repos: { a, b } }));
  expect(run.status).toBe('succeeded');
  return run;
}

async function preview(request: RerunRequest): Promise<RerunPreview> {
  const result = await engine.planRerun(request);
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  return result.preview;
}

/** What the user's repos and the runs folder hold: branches, worktrees and run folders. */
async function outside(): Promise<unknown> {
  return {
    branches: [a, b].map(repo => git(repo, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/')),
    worktrees: [a, b].map(repo => git(repo, 'worktree', 'list', '--porcelain')),
    runs: (await readdir(join(root.dir, 'runs'))).sort(),
  };
}

/** The preview's actions in the words of the real run's statuses. */
const asStatuses = (p: RerunPreview) => p.nodes.map(node => `${node.path} ${({ reuse: 'reused', run: 'succeeded', skip: 'skipped', patch: 'succeeded', fresh: 'succeeded' })[node.action]}`);

describe('planRerun', () => {
  it('previews a rerun from a slice: reuse before it, run from it, the tips restored, and it matches the real rerun', async () => {
    const parent = await parentRun();
    const before = await outside();
    const request: RerunRequest = { parent: parent.id, from: { step: 'build', slice: { index: 2 } } };
    const p = await preview(request);
    expect(p).toMatchObject({ parent: parent.id, mode: 'reforge', from: 'build:02', pipeline: { name: 'stack-demo', snapshot: false }, warnings: [], extraContext: [] });
    expect(p.nodes.map(node => `${node.path} ${node.action}`)).toEqual([
      'prepare reuse', 'slice reuse', 'build run',
      'build/01-model/implement reuse', 'build/01-model/check reuse',
      'build/02-api/implement run', 'build/02-api/check run',
      'build/03-ui/implement run', 'build/03-ui/check run',
      'report run',
    ]);
    expect(p.nodes.find(node => node.path === 'prepare')?.reusedFrom).toBe(parent.id);
    const refs = await engine.getRefs(parent.id);
    expect(p.restore).toEqual({
      a: { sha: refs?.['a']?.sha, slices: [{ key: '01-model', path: 'build/01-model', sha: refs?.['a']?.slices['01-model']?.sha }] },
      b: { sha: refs?.['b']?.sha, slices: [] },
    });
    expect(await outside()).toEqual(before);

    const { run } = await finish(await engine.rerun(request));
    expect((await engine.getRun(run.id))?.steps.map(s => `${s.path} ${s.status}`)).toEqual(asStatuses(p));
  });

  it('previews a rerun from a top-level step: a stack whose slicer runs again has no known slices; after `to` is skipped', async () => {
    const parent = await parentRun();
    const p = await preview({ parent: parent.id, from: { step: 'slice' } });
    expect(p.nodes.map(node => `${node.path} ${node.action}${node.slicesRegenerated === true ? ' (slices regenerated)' : ''}`)).toEqual([
      'prepare reuse', 'slice run', 'build run (slices regenerated)', 'report run',
    ]);
    const until = await preview({ parent: parent.id, from: { step: 'slice' }, to: 'slice' });
    expect(until.to).toBe('slice');
    expect(until.nodes.map(node => `${node.path} ${node.action}`)).toEqual(['prepare reuse', 'slice run', 'build skip', 'report skip']);
    // From the stack itself its slices are known (the slicer is reused): every slice runs.
    const stack = await preview({ parent: parent.id, from: { step: 'build' } });
    expect(stack.nodes.filter(node => node.path.startsWith('build/')).every(node => node.action === 'run')).toBe(true);
    expect(stack.nodes.find(node => node.path === 'build')?.slicesRegenerated).toBeUndefined();
    expect(sliced).toBe(1);
  });

  it('warns for a reused node whose context changed, exactly like the real rerun', async () => {
    const parent = await parentRun();
    await writeFile(join(project, 'context/notes.md'), 'Slice smaller.\n');
    const request: RerunRequest = { parent: parent.id, from: { step: 'build', slice: { index: 3 } } };
    const p = await preview(request);
    const message = `reused step \`slice\` changed since run ${parent.id}: context`;
    expect(p.warnings).toEqual([message]);
    expect(p.nodes.find(node => node.path === 'slice')?.warning).toEqual({ message, changed: ['context'] });
    expect(p.nodes.filter(node => node.warning !== undefined)).toHaveLength(1);

    const { run, events } = await finish(await engine.rerun(request));
    const real = events.flatMap(e => e.type === 'Warning' ? [{ path: e.path, message: e.message, changed: e.changed }] : []);
    expect(p.nodes.flatMap(node => node.warning !== undefined ? [{ path: node.path, ...node.warning }] : [])).toEqual(real);
    expect(p.warnings).toEqual(run.warnings);
    // With the snapshot neither warns.
    expect((await preview({ ...request, snapshot: true })).warnings).toEqual([]);
  });

  it('warns for a reused node whose instructions changed, with the same warnings as the real rerun', async () => {
    const parent = await parentRun();
    await writeFile(join(project, 'context/slicer.md'), 'Cut the work in fewer slices.\n');
    const request: RerunRequest = { parent: parent.id, from: { step: 'report' } };
    const p = await preview(request);
    const message = `reused step \`slice\` changed since run ${parent.id}: instructions`;
    expect(p.nodes.find(node => node.path === 'slice')?.warning).toEqual({ message, changed: ['instructions'] });
    expect(p.nodes.filter(node => node.warning !== undefined).map(node => node.path)).toEqual(['slice']);

    const { run, events } = await finish(await engine.rerun(request));
    expect(events.flatMap(e => e.type === 'Warning' ? [e.message] : [])).toEqual(p.warnings);
    expect(run.warnings).toEqual(p.warnings);
  });

  it('carries the inherited and the new extra context', async () => {
    const parent = await parentRun();
    const { run: first } = await finish(await engine.rerun({ parent: parent.id, from: { step: 'report' }, extraContext: { texts: ['first'] } }));
    await writeFile(join(project, 'more.md'), 'more\n');
    const p = await preview({ parent: first.id, from: { step: 'report' }, extraContext: { texts: ['second'], files: ['more.md'] } });
    expect(p.extraContext).toEqual([
      { kind: 'text', addedBy: first.id, note: 'first' },
      { kind: 'text', note: 'second' },
      { kind: 'file', source: join(project, 'more.md') },
    ]);
  });

  it('leaves nothing behind and publishes nothing to the engine\'s subscribers', async () => {
    const parent = await parentRun();
    const before = await outside();
    const seen: EngineEvent[] = [];
    engine.subscribe(event => seen.push(event));
    await preview({ parent: parent.id, from: { step: 'build', slice: { index: 2 } } });
    await preview({ parent: parent.id, from: { step: 'report' } });
    expect(seen).toEqual([]);
    expect(await outside()).toEqual(before);
    expect(await engine.listRuns()).toHaveLength(1);
  });

  it('returns the same validation errors as rerun, and a failed preview leaves nothing behind', async () => {
    const parent = await parentRun();
    const before = await outside();
    const requests: RerunRequest[] = [
      { parent: parent.id, from: { step: 'build', slice: { index: 9 } } },
      { parent: parent.id, from: { step: 'nope' } },
      { parent: '20990101-0000-abc', from: { step: 'slice' } },
      { parent: parent.id, from: { step: 'slice' }, extraContext: { files: ['../outside.md'] } },
    ];
    for (const request of requests) {
      const planned = await engine.planRerun(request);
      expect(await outside()).toEqual(before);
      const started = await engine.rerun(request);
      expect(planned.ok).toBe(false);
      expect(planned.ok ? [] : planned.errors).toEqual(started.ok ? ['started'] : started.errors);
    }
    expect(await engine.listRuns()).toHaveLength(1);
  });

  it('previews a patch: patched and fresh nodes, the commits each repo replays, and it matches the real patch', async () => {
    const parent = await parentRun();
    const before = await outside();
    const request: RerunRequest = { parent: parent.id, from: { step: 'build', slice: { index: 2 } }, mode: 'patch', extraContext: { texts: ['Name things better.'] } };
    const p = await preview(request);
    expect(p.mode).toBe('patch');
    expect(p.nodes.map(node => `${node.path} ${node.action}`)).toEqual([
      'prepare reuse', 'slice reuse', 'build patch',
      'build/01-model/implement reuse', 'build/01-model/check reuse',
      'build/02-api/implement patch', 'build/02-api/check patch',
      'build/03-ui/implement patch', 'build/03-ui/check patch',
      'report patch',
    ]);
    expect(await outside()).toEqual(before);

    const { run } = await finish(await engine.rerun(request));
    const nodes = (await engine.getRun(run.id))?.steps ?? [];
    expect(nodes.map(s => `${s.path} ${s.status}`)).toEqual(asStatuses(p));
    const replayed: Record<string, { path: string; commits: readonly string[] }[]> = {};
    for (const node of nodes) {
      for (const [repo, commits] of Object.entries(node.replayed ?? {})) {
        if (commits.length > 0) {
          (replayed[repo] ??= []).push({ path: node.path, commits });
        }
      }
    }
    expect(p.replay).toEqual(replayed);
    expect(p.replay?.['a']?.map(r => r.path)).toEqual(['build/02-api/implement']);
    expect(p.replay?.['b']?.map(r => r.path)).toEqual(['build/02-api/implement', 'build/03-ui/implement']);
  });

  it('previews a patch until `to`: nothing after it replays; a reforge lists no replay', async () => {
    const parent = await parentRun();
    const until = await preview({ parent: parent.id, from: { step: 'slice' }, to: 'slice', mode: 'patch', extraContext: { texts: ['Fewer slices.'] } });
    expect(until.nodes.map(node => `${node.path} ${node.action}`)).toEqual(['prepare reuse', 'slice patch', 'build skip', 'report skip']);
    expect(until.replay).toEqual({});
    expect((await preview({ parent: parent.id, from: { step: 'build', slice: { index: 2 } } })).replay).toBeUndefined();
  });

  it('marks the row a pause target pauses after: a step, a slice\'s last node, or the stack of a regenerated list', async () => {
    const parent = await parentRun();
    const marked = (p: RerunPreview) => p.nodes.filter(node => node.pausesAfter === true).map(node => node.path);
    const slice = await preview({ parent: parent.id, from: { step: 'build', slice: { index: 2 } }, pauseAfter: 'build:3' });
    expect(slice.pauseAfter).toBe('build:03');
    expect(marked(slice)).toEqual(['build/03-ui/check']);
    expect(marked(await preview({ parent: parent.id, from: { step: 'build', slice: { index: 2 } }, pauseAfter: 'build' }))).toEqual(['build']);
    const regenerated = await preview({ parent: parent.id, from: { step: 'slice' }, pauseAfter: 'build:api' });
    expect(regenerated.pauseAfter).toBe('build:api');
    expect(marked(regenerated)).toEqual(['build']);
    const plain = await preview({ parent: parent.id, from: { step: 'slice' } });
    expect(plain.pauseAfter).toBeUndefined();
    expect(marked(plain)).toEqual([]);
    const refused = await engine.planRerun({ parent: parent.id, from: { step: 'build' }, pauseAfter: 'slice' });
    expect(refused.ok ? [] : refused.errors.map(e => e.code)).toEqual(['invalid-value']);
  });

  it('leaves nothing behind when it fails partway, after one repo\'s scratch worktree exists', async () => {
    const parent = await parentRun();
    const before = await outside();
    let failing = false;
    let worktreesOfA = '';
    const flaky: GitClientFactory = path => {
      const client = gitCli(path);
      if (!failing || !path.startsWith(b)) {
        return client;
      }
      return Object.assign(Object.create(client) as typeof client, {
        addWorktree: () => {
          worktreesOfA = git(a, 'worktree', 'list', '--porcelain');
          return Promise.reject(new Error('addWorktree failed for b'));
        },
      });
    };
    const broken = createEngine({ projectRoot: project, runsDir: join(root.dir, 'runs'), overrides: { executors: { agent: slicerExecutor }, git: flaky } });
    failing = true;
    const planned = await broken.planRerun({ parent: parent.id, from: { step: 'report' } });
    expect(planned.ok).toBe(false);
    expect(planned.ok ? [] : planned.errors.map(e => e.code)).toEqual(['run-setup-failed']);
    // a's scratch worktree existed when b failed, and is gone now.
    expect(worktreesOfA.split('worktree ').length).toBe(git(a, 'worktree', 'list', '--porcelain').split('worktree ').length + 1);
    expect(await outside()).toEqual(before);
    expect(await broken.listRuns()).toHaveLength(1);
  });
});
