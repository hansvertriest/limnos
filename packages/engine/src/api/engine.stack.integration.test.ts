// Runs a foreach stack end to end on two throwaway git repos (never a real user repo). The stack's
// sub-steps are commands; the slicer is an agent step faked by a test executor.
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineEvent } from '../events/engine-event.js';
import type { StepExecutor } from '../execution/step-executor.js';
import type { Refs } from '../run/refs.js';
import { git, tempRoot } from '../testing/temp-repos.js';
import type { TempRoot } from '../testing/temp-repos.js';
import { createEngine } from './engine.js';
import type { Engine } from './engine.js';

const fixtures = fileURLToPath(new URL('../../fixtures/project', import.meta.url));

const SLICES = [
  { id: 'model', title: 'Model', description: 'The data model.', repos: ['a'] },
  { id: 'api', title: 'API', description: 'Both repos.', dependsOn: ['model'] },
  { id: 'ui', title: 'UI', description: 'Only b.', repos: ['b'] },
];

let root: TempRoot;
let a: string;
let b: string;

beforeEach(async () => {
  root = await tempRoot('limnos-stack-');
  a = await root.repo('a');
  b = await root.repo('b');
});

afterEach(async () => {
  await root.remove();
});

/** An agent executor that "slices" by writing the given list. */
function slicer(slices: unknown = { slices: SLICES }): StepExecutor {
  return {
    async execute(invocation) {
      await writeFile(join(invocation.outputDir, 'slices.json'), JSON.stringify(slices));
      return { ok: true, finalMessage: 'sliced', durationMs: 1 };
    },
  };
}

function engineFor(agent: StepExecutor): Engine {
  return createEngine({ projectRoot: fixtures, runsDir: join(root.dir, 'runs'), overrides: { executors: { agent } } });
}

async function runStack(agent: StepExecutor = slicer(), pipeline = 'pipelines/stack-demo.yaml') {
  const engine = engineFor(agent);
  const result = await engine.startRun({ pipeline, repos: { a, b } });
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  const events: EngineEvent[] = [];
  result.handle.subscribe(event => events.push(event));
  const run = await result.handle.done;
  return { engine, run, events, dir: join(root.dir, 'runs', run.id) };
}

/** Subjects of a branch's commits, newest first. */
function log(repo: string, branch: string): string[] {
  return git(repo, 'log', '--format=%s', branch).split('\n');
}

describe('a foreach stack over two repos', () => {
  it('stacks a branch per slice in the repos it lists and commits each slice on its own branch', async () => {
    const { run } = await runStack();
    expect(run.status).toBe('succeeded');
    const branch = (key: string) => `limnos/${run.id}/${key}`;

    // a: run → 01-model → 02-api; b: run → 02-api → 03-ui.
    expect(git(a, 'branch', '--list', `limnos/${run.id}/*`, '--format=%(refname:short)').split('\n')).toEqual([branch('01-model'), branch('02-api'), branch('run')]);
    expect(git(b, 'branch', '--list', `limnos/${run.id}/*`, '--format=%(refname:short)').split('\n')).toEqual([branch('02-api'), branch('03-ui'), branch('run')]);
    expect(log(a, branch('02-api'))).toEqual([
      'limnos(build/02-api): changes from implement', 'limnos(build/01-model): changes from implement', 'limnos(prepare): changes from step prepare', 'initial',
    ]);
    expect(log(b, branch('03-ui'))).toEqual(['limnos(build/03-ui): changes from implement', 'limnos(build/02-api): changes from implement', 'initial']);
    // Each slice's files are committed on its own branch, in its own repos.
    expect(git(a, 'show', '--name-only', '--format=', branch('01-model'))).toBe('model.txt');
    expect(git(a, 'show', '--name-only', '--format=', branch('02-api'))).toBe('api.txt');
    expect(git(b, 'show', '--name-only', '--format=', branch('02-api'))).toBe('api.txt');
    expect(git(b, 'show', '--name-only', '--format=', branch('03-ui'))).toBe('ui.txt');
    expect(git(a, 'rev-parse', `${branch('01-model')}^`)).toBe(git(a, 'rev-parse', branch('run')));
    expect(git(b, 'rev-parse', `${branch('02-api')}^`)).toBe(git(b, 'rev-parse', branch('run')));
    // The source checkouts are untouched.
    expect(git(a, 'branch', '--show-current')).toBe('main');
    expect(git(b, 'status', '--porcelain')).toBe('');
  });

  it('runs the steps after the stack on the top of each repo\'s stack', async () => {
    const { run, dir, engine } = await runStack();
    expect(git(join(dir, 'workspace/a'), 'branch', '--show-current')).toBe(`limnos/${run.id}/02-api`);
    expect(git(join(dir, 'workspace/b'), 'branch', '--show-current')).toBe(`limnos/${run.id}/03-ui`);
    const [inA = '', inB = ''] = (await engine.readOutput(run.id, { step: 'report' }, 'tree') ?? '').split('\n\n');
    const files = (listing: string) => listing.trim().split('\n').slice(1).sort();
    expect(files(inA)).toEqual(['README.md', 'api.txt', 'base.txt', 'model.txt']);
    expect(files(inB)).toEqual(['README.md', 'api.txt', 'ui.txt']);
    // `{{steps.build.outputs.note}}` is every slice's note, in order.
    expect(await engine.readOutput(run.id, { step: 'report' }, 'notes')).toBe(
      `1 limnos/${run.id}/01-model\n2 limnos/${run.id}/02-api\n3 limnos/${run.id}/03-ui\n`,
    );
  });

  it('records refs per repo and slice, the documented layout and the slice events', async () => {
    const { run, dir, events, engine } = await runStack();
    const sha = (repo: string, key: string) => git(repo, 'rev-parse', `limnos/${run.id}/${key}`);
    const slice = (repo: string, key: string) => ({ branch: `limnos/${run.id}/${key}`, sha: sha(repo, key) });
    const refs = JSON.parse(await readFile(join(dir, 'refs.json'), 'utf8')) as Refs;
    expect(refs).toEqual({
      a: { branch: `limnos/${run.id}/run`, sha: sha(a, 'run'), slices: { '01-model': slice(a, '01-model'), '02-api': slice(a, '02-api') } },
      b: { branch: `limnos/${run.id}/run`, sha: sha(b, 'run'), slices: { '02-api': slice(b, '02-api'), '03-ui': slice(b, '03-ui') } },
    });

    expect((await readdir(join(dir, 'steps/build'))).sort()).toEqual(['01-model', '02-api', '03-ui', 'status.json']);
    expect((await readdir(join(dir, 'steps/build/02-api'))).sort()).toEqual(['check', 'implement']);
    expect(existsSync(join(dir, 'steps/build/02-api/implement/status.json'))).toBe(true);
    expect(await readFile(join(dir, 'steps/build/02-api/implement/out/note.txt'), 'utf8')).toBe(`2 limnos/${run.id}/02-api\n`);
    expect(JSON.parse(await readFile(join(dir, 'steps/slice/out/slices.json'), 'utf8'))).toEqual({ slices: SLICES });

    const nodes = (await engine.getRun(run.id))?.steps.map(s => `${s.path} ${s.kind} ${s.status}`);
    expect(nodes).toEqual([
      'prepare command succeeded', 'slice agent succeeded', 'build stack succeeded',
      'build/01-model/implement command succeeded', 'build/01-model/check command succeeded',
      'build/02-api/implement command succeeded', 'build/02-api/check command succeeded',
      'build/03-ui/implement command succeeded', 'build/03-ui/check command succeeded',
      'report command succeeded',
    ]);
    expect((await engine.getStep(run.id, { step: 'build', slice: { id: 'ui' }, subStep: 'implement' }))?.commits).toEqual({ b: sha(b, '03-ui') });
    expect((await engine.getStep(run.id, { step: 'build', slice: { index: 2 }, subStep: 'implement' }))?.commits).toEqual({ a: sha(a, '02-api'), b: sha(b, '02-api') });

    expect((await engine.getNodes(run.id, { step: 'build', slice: { index: 2 } })).map(n => n.path)).toEqual(['build/02-api/implement', 'build/02-api/check']);
    expect((await engine.getNodes(run.id, { step: 'build', slice: { id: 'ui' }, subStep: 'check' })).map(n => n.path)).toEqual(['build/03-ui/check']);
    expect((await engine.getNodes(run.id, { step: 'build' })).length).toBe(7);
    expect(await engine.getStep(run.id, { step: 'build', slice: { index: 2 } })).toBeUndefined();
    const kinds = events
      .filter(e => e.type !== 'Log' && ('path' in e && e.path !== undefined && e.path.startsWith('build')))
      .map(e => `${e.type} ${'path' in e ? e.path ?? '' : ''}${'repo' in e ? ` ${e.repo}` : ''}`);
    expect(kinds).toEqual([
      'StepStarted build',
      'SliceStarted build/01-model', 'BranchCreated build/01-model a',
      'StepStarted build/01-model/implement', 'Committed build/01-model/implement a', 'StepFinished build/01-model/implement',
      'StepStarted build/01-model/check', 'StepFinished build/01-model/check', 'SliceFinished build/01-model',
      'SliceStarted build/02-api', 'BranchCreated build/02-api a', 'BranchCreated build/02-api b',
      'StepStarted build/02-api/implement', 'Committed build/02-api/implement a', 'Committed build/02-api/implement b', 'StepFinished build/02-api/implement',
      'StepStarted build/02-api/check', 'StepFinished build/02-api/check', 'SliceFinished build/02-api',
      'SliceStarted build/03-ui', 'BranchCreated build/03-ui b',
      'StepStarted build/03-ui/implement', 'Committed build/03-ui/implement b', 'StepFinished build/03-ui/implement',
      'StepStarted build/03-ui/check', 'StepFinished build/03-ui/check', 'SliceFinished build/03-ui',
      'StepFinished build',
    ]);
    const journal = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as EngineEvent);
    expect(journal).toEqual(events);
  });

  it('fails the slice when a sub-step changes a repo the slice does not list', async () => {
    const yaml = await readFile(join(fixtures, 'pipelines/stack-demo.yaml'), 'utf8');
    const stray = join(root.dir, 'project/pipelines/stray.yaml');
    await mkdir(join(root.dir, 'project/pipelines'), { recursive: true });
    await writeFile(stray, yaml.replace('name: stack-demo', 'name: stray').replace('&& echo "{{slice.index}}', '&& touch b/stray.txt && echo "{{slice.index}}'));
    const engine = createEngine({ projectRoot: join(root.dir, 'project'), runsDir: join(root.dir, 'runs'), overrides: { executors: { agent: slicer() } } });
    const result = await engine.startRun({ pipeline: 'pipelines/stray.yaml', repos: { a, b } });
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    const run = await result.handle.done;
    expect(run.status).toBe('failed');
    expect(run.error).toBe('slice 01-model: implement: changed files in b (stray.txt), a repo slice 01-model doesn\'t list (it lists a)');
    expect(git(b, 'branch', '--list', `limnos/${run.id}/01-model`)).toBe('');
    expect(git(a, 'rev-list', '--count', `limnos/${run.id}/01-model`)).toBe(git(a, 'rev-list', '--count', `limnos/${run.id}/run`));
    const statuses = (await engine.getRun(run.id))?.steps.map(s => `${s.path} ${s.status}`);
    expect(statuses).toEqual([
      'prepare succeeded', 'slice succeeded', 'build failed',
      'build/01-model/implement failed', 'build/01-model/check skipped',
      'build/02-api/implement skipped', 'build/02-api/check skipped',
      'build/03-ui/implement skipped', 'build/03-ui/check skipped',
      'report skipped',
    ]);
  });

  it('fails the slicer, not the stack, on a slice list that names an unknown repo', async () => {
    const { run, engine } = await runStack(slicer({ slices: [{ id: 'x', title: 'X', description: '', repos: ['c'] }] }));
    expect(run.status).toBe('failed');
    expect(run.error).toBe('output `slices` (slices.json): slices[0].repos: the run has no repo `c`');
    expect((await engine.getRun(run.id))?.steps.map(s => `${s.path} ${s.status}`)).toEqual(['prepare succeeded', 'slice failed', 'build skipped', 'report skipped']);
  });
});
