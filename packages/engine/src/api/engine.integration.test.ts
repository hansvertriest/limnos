// Runs whole pipelines end to end on throwaway git repos (never a real user repo).
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineEvent } from '../events/engine-event.js';
import { AgentStepExecutor } from '../execution/agent-step-executor.js';
import type { QueryFunction } from '../execution/agent-step-executor.js';
import type { StepExecutor } from '../execution/step-executor.js';
import { scriptedSession } from '../testing/fake-agent-session.js';
import type { Refs } from '../run/refs.js';
import { git, tempRoot } from '../testing/temp-repos.js';
import type { TempRoot } from '../testing/temp-repos.js';
import { createEngine } from './engine.js';
import type { Engine, RunHandle } from './engine.js';

const fixtures = fileURLToPath(new URL('../../fixtures/project', import.meta.url));

let root: TempRoot;
let a: string;
let b: string;
let engine: Engine;

beforeEach(async () => {
  root = await tempRoot('limnos-run-');
  a = await root.repo('a');
  b = await root.repo('b');
  await mkdir(join(root.dir, 'project/pipelines'), { recursive: true });
  await copyFile(join(fixtures, 'pipelines/command-demo.yaml'), join(root.dir, 'project/pipelines/command-demo.yaml'));
  await writeFile(join(root.dir, 'project/brief.md'), '# Brief\n');
  engine = createEngine({ projectRoot: join(root.dir, 'project'), runsDir: join(root.dir, 'project/runs') });
});

afterEach(async () => {
  await root.remove();
});

async function start(extra: { to?: string; pipeline?: string } = {}): Promise<RunHandle> {
  const result = await engine.startRun({
    pipeline: extra.pipeline ?? 'pipelines/command-demo.yaml',
    inputs: { brief: 'brief.md' },
    repos: { a, b },
    ...extra.to !== undefined ? { to: extra.to } : {},
  });
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  return result.handle;
}

describe('a command-only run over two repos', () => {
  it('creates the workspace and branches, commits in the right repo and writes the documented layout', async () => {
    const handle = await start();
    const events: EngineEvent[] = [];
    handle.subscribe(event => events.push(event));
    const run = await handle.done;
    expect(run.status).toBe('succeeded');

    const dir = join(root.dir, 'project/runs', run.id);
    const branch = `limnos/${run.id}/run`;
    // Worktrees on the run branch; the source checkouts stay on main and untouched.
    expect(git(join(dir, 'workspace/a'), 'branch', '--show-current')).toBe(branch);
    expect(git(join(dir, 'workspace/b'), 'branch', '--show-current')).toBe(branch);
    expect(git(a, 'branch', '--show-current')).toBe('main');
    expect(git(a, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(a, 'note.txt'))).toBe(false);
    // write-a committed only in a, write-b only in b; the commit: none steps made no commits.
    expect(git(a, 'log', '--format=%s', branch).split('\n')).toEqual(['limnos(write-a): changes from step write-a', 'initial']);
    expect(git(b, 'log', '--format=%s', branch).split('\n')).toEqual(['limnos(write-b): changes from step write-b', 'initial']);
    expect(git(a, 'show', `${branch}:note.txt`)).toBe('hello from limnos');

    // The documented layout.
    expect((await readdir(dir)).sort()).toEqual(['events.jsonl', 'inputs', 'pipeline', 'refs.json', 'run.json', 'run.log', 'steps', 'workspace']);
    expect(existsSync(join(dir, 'pipeline/pipeline.yaml'))).toBe(true);
    expect(await readFile(join(dir, 'inputs/brief.md'), 'utf8')).toBe('# Brief\n');
    expect((await readdir(join(dir, 'steps'))).sort()).toEqual(['check', 'list', 'write-a', 'write-b']);
    expect(existsSync(join(dir, 'steps/list/status.json'))).toBe(true);
    expect(await readFile(join(dir, 'steps/list/stdout.log'), 'utf8')).toBe(`hi from ${run.id}\n`);
    expect(await readFile(join(dir, 'steps/list/out/files.txt'), 'utf8')).toContain('note.txt');

    const runJson = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8')) as Record<string, unknown>;
    expect(runJson).toMatchObject({
      formatVersion: 4, id: run.id, pipeline: 'command-demo', status: 'succeeded', owner: { pid: process.pid, host: hostname() },
      repos: { a: { path: a, base: 'main', baseSha: git(a, 'rev-parse', 'main'), worktree: join(dir, 'workspace/a'), branch } },
      inputs: { note: { type: 'text', value: 'hello from limnos' }, brief: { type: 'file', path: join(dir, 'inputs/brief.md') } },
    });
    const refs = JSON.parse(await readFile(join(dir, 'refs.json'), 'utf8')) as Refs;
    expect(refs).toEqual({
      a: { branch, sha: git(a, 'rev-parse', branch), slices: {} },
      b: { branch, sha: git(b, 'rev-parse', branch), slices: {} },
    });

    // events.jsonl holds what subscribers saw, in order.
    const journal = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as EngineEvent);
    expect(journal).toEqual(events);
    expect(events.map(e => e.seq)).toEqual(events.map((_e, i) => i + 1));
    const kinds = events.filter(e => e.type !== 'Log').map(e => `${e.type}${'path' in e && e.path !== undefined ? ` ${e.path}` : ''}${'repo' in e ? ` ${e.repo}` : ''}`);
    expect(kinds).toEqual([
      'RunStarted', 'BranchCreated a', 'BranchCreated b',
      'StepStarted write-a', 'Committed write-a a', 'StepFinished write-a',
      'StepStarted list', 'StepFinished list',
      'StepStarted write-b', 'Committed write-b b', 'StepFinished write-b',
      'StepStarted check', 'StepFinished check',
      'RunFinished',
    ]);
    expect(await readFile(join(dir, 'run.log'), 'utf8')).toMatch(/run succeeded in \d+ ms\n$/);
  });

  it('names runs after the scoping doc: a rerun keeps the inherited doc\'s slug and takes an overridden one', async () => {
    const parent = await (await start()).done;
    expect(parent.id).toMatch(/^brief-\d{8}-\d{4}-[0-9a-f]{3}$/);
    const inherited = await engine.rerun({ parent: parent.id, from: { step: 'write-b' } });
    expect(inherited.ok).toBe(true);
    expect(inherited.ok && (await inherited.handle.done).id).toMatch(/^brief-\d{8}-/);
    await writeFile(join(root.dir, 'project/Checkout V2.md'), '# Checkout\n');
    const overridden = await engine.rerun({ parent: parent.id, from: { step: 'write-a' }, inputs: { brief: 'Checkout V2.md' } });
    expect(overridden.ok).toBe(true);
    expect(overridden.ok && (await overridden.handle.done).id).toMatch(/^checkout-v2-\d{8}-/);
    expect((await engine.listRuns()).map(run => run.id)).toHaveLength(3);
  });

  it('answers queries about the run', async () => {
    const run = await (await start()).done;
    const details = await engine.getRun(run.id);
    expect(details?.steps.map(s => [s.path, s.status])).toEqual([['write-a', 'succeeded'], ['list', 'succeeded'], ['write-b', 'succeeded'], ['check', 'succeeded']]);
    expect(details?.steps[0]?.commits['a']).toBe(git(a, 'rev-parse', `limnos/${run.id}/run`));
    expect(await engine.listRuns()).toEqual([expect.objectContaining({ id: run.id, pipeline: 'command-demo', status: 'succeeded' })]);
    expect((await engine.getStep(run.id, { step: 'list' }))?.status).toBe('succeeded');
    expect(await engine.getStep(run.id, { step: 'nope' })).toBeUndefined();
    expect(await engine.readOutput(run.id, { step: 'list' }, 'files')).toContain('README.md');
    expect(await engine.readOutput(run.id, { step: 'list' }, 'nope')).toBeUndefined();
    expect(await engine.readTranscript(run.id, { step: 'write-a' })).toEqual([{ type: 'log', stream: 'stdout', text: 'wrote a/note.txt\n' }]);
    expect((await engine.getRefs(run.id, 'b'))?.sha).toBe(git(b, 'rev-parse', `limnos/${run.id}/run`));
    expect(Object.keys(await engine.getRefs(run.id) ?? {})).toEqual(['a', 'b']);
    expect(await engine.getRun('nope')).toBeUndefined();
    expect(await engine.getRun(`../runs/${run.id}`)).toBeUndefined();
    expect(await engine.getRefs(`./${run.id}`)).toBeUndefined();
    expect(await engine.readTranscript(`../runs/${run.id}`, { step: 'write-a' })).toBeUndefined();
    expect(await engine.readLog(run.id, { step: 'list' }, 'stdout')).toBe(`hi from ${run.id}\n`);
    expect(await engine.readLog(run.id, { step: 'list' }, 'stderr')).toBeUndefined();
    expect(await engine.readLog(run.id, { step: 'nope' }, 'stdout')).toBeUndefined();
    expect(await engine.readContext(run.id, { step: 'list' })).toEqual([]);
    expect(await engine.readContext(run.id, { step: 'nope' })).toBeUndefined();
  });

  it('loads the pipeline of a run from its snapshot, even after the project file changed', async () => {
    const run = await (await start()).done;
    await writeFile(join(root.dir, 'project/pipelines/command-demo.yaml'), 'name: changed\n');
    const loaded = await engine.getRunPipeline(run.id);
    expect(loaded?.ok === true ? loaded.pipeline.steps.map(step => step.id) : loaded).toEqual(['write-a', 'list', 'write-b', 'check']);
    expect(await engine.getRunPipeline('20261224-0000-abc')).toBeUndefined();
  });

  it('says which later steps read each output of a run\'s snapshot', async () => {
    const run = await (await start()).done;
    expect(await engine.outputReaders(run.id)).toEqual([
      { output: { step: 'list', name: 'files' }, readers: [{ step: 'write-b', how: 'template' }] },
    ]);
    expect(await engine.outputReaders('20261224-0000-abc')).toBeUndefined();
  });

  it('lists the project\'s pipeline files, each loaded, with line and column on errors', async () => {
    await writeFile(join(root.dir, 'project/pipelines/broken.yml'), 'name: broken\nsteps:\n  - id: x\n    kind: nope\n');
    await writeFile(join(root.dir, 'project/pipelines/notes.txt'), 'not a pipeline');
    const files = await engine.listPipelines();
    expect(files.map(file => [file.path, file.ok])).toEqual([['pipelines/broken.yml', false], ['pipelines/command-demo.yaml', true]]);
    const broken = files[0];
    expect(broken?.ok === false ? broken.errors[0] : undefined).toMatchObject({ line: expect.any(Number) as unknown, column: expect.any(Number) as unknown });
    const empty = createEngine({ projectRoot: join(root.dir, 'nowhere'), runsDir: join(root.dir, 'runs') });
    expect(await empty.listPipelines()).toEqual([]);
  });

  it('stops after --to and marks the rest skipped', async () => {
    const run = await (await start({ to: 'list' })).done;
    expect(run).toMatchObject({ status: 'succeeded', to: 'list' });
    const steps = (await engine.getRun(run.id))?.steps.map(s => [s.path, s.status]);
    expect(steps).toEqual([['write-a', 'succeeded'], ['list', 'succeeded'], ['write-b', 'skipped'], ['check', 'skipped']]);
    expect(git(b, 'rev-list', '--count', `limnos/${run.id}/run`)).toBe('1');
  });

  it('stops on a failing step and fails the run', async () => {
    const yaml = (await readFile(join(root.dir, 'project/pipelines/command-demo.yaml'), 'utf8')).replace('test -f b/listed.txt', 'test -f b/missing.txt');
    await writeFile(join(root.dir, 'project/pipelines/failing.yaml'), yaml.replace('run: cp ', 'run: exit 4 && cp '));
    const run = await (await start({ pipeline: 'pipelines/failing.yaml' })).done;
    expect(run).toMatchObject({ status: 'failed', error: 'the command exited with code 4' });
    const steps = (await engine.getRun(run.id))?.steps.map(s => [s.path, s.status, s.exitCode]);
    expect(steps).toEqual([['write-a', 'succeeded', 0], ['list', 'succeeded', 0], ['write-b', 'failed', 4], ['check', 'skipped', undefined]]);
  });

  it('cancels: stops the running command, fails the step and the run, skips the rest and never leaves `running`', async () => {
    const yaml = await readFile(join(fixtures, 'pipelines/command-demo.yaml'), 'utf8');
    await writeFile(join(root.dir, 'project/pipelines/slow.yaml'), yaml
      .replace('name: command-demo', 'name: slow')
      .replace('run: ls {{repos.a.path}} {{repos.b.path}} > files.txt', 'run: echo listing && sleep 30 && ls > files.txt'));
    const handle = await start({ pipeline: 'pipelines/slow.yaml' });
    handle.subscribe(event => {
      if (event.type === 'Log' && event.path === 'list') {
        handle.cancel();
      }
    });
    const run = await handle.done;
    expect(run).toMatchObject({ status: 'failed', error: 'the run was cancelled' });
    expect(run.durationMs).toBeLessThan(10_000);
    const details = await engine.getRun(run.id);
    expect(details?.run.status).toBe('failed');
    expect(details?.steps.map(s => `${s.path} ${s.status}${s.error !== undefined ? ` (${s.error})` : ''}`)).toEqual([
      'write-a succeeded', 'list failed (cancelled)', 'write-b skipped', 'check skipped',
    ]);
    handle.cancel();
  });

  it('rejects a bad request before creating anything', async () => {
    const result = await engine.startRun({ pipeline: 'pipelines/command-demo.yaml', repos: { a }, to: 'nope' });
    expect(result.ok ? [] : result.errors.map(e => [e.code, e.path])).toEqual([['unknown-step', 'to'], ['missing-repo', 'repos.b']]);
    const missing = await engine.startRun({ pipeline: 'pipelines/none.yaml' });
    expect(missing.ok ? [] : missing.errors.map(e => e.code)).toEqual(['file-not-found']);
    expect(existsSync(join(root.dir, 'project/runs'))).toBe(false);
  });

  it('checks base overrides before creating anything, and lists the branches a repo offers', async () => {
    const result = await engine.startRun({ pipeline: 'pipelines/command-demo.yaml', inputs: { brief: 'brief.md' }, repos: { a, b }, bases: { a: 'nope', brief: 'main' } });
    expect(result.ok ? [] : result.errors.map(e => [e.code, e.path])).toEqual([['unknown-repo', 'bases.brief'], ['unknown-ref', 'bases.a']]);
    expect(existsSync(join(root.dir, 'project/runs'))).toBe(false);

    git(a, 'branch', 'feature-x');
    const listed = await engine.listBranches('../a');
    expect(listed.ok ? listed.branches : listed.errors).toMatchObject({ path: a, current: 'main', remote: [] });
    expect(listed.ok ? [...listed.branches.local].sort() : []).toEqual(['feature-x', 'main']);
    const notRepo = await engine.listBranches('.');
    expect(notRepo.ok ? [] : notRepo.errors.map(e => [e.code, e.path])).toEqual([['not-a-repo', 'path']]);
  });

  it('returns a setup failure and leaves no half-made run folder when the snapshot fails', async () => {
    const loaded = await engine.loadPipeline('pipelines/command-demo.yaml');
    if (!loaded.ok) {
      throw new Error(JSON.stringify(loaded.errors));
    }
    // A pipeline object that skipped validation and references a file outside the project root.
    const pipeline = { ...loaded.pipeline, referencedFiles: ['../outside.md'] };
    const result = await engine.startRun({ pipeline, inputs: { brief: 'brief.md' }, repos: { a, b } });
    expect(result.ok ? [] : result.errors.map(e => e.code)).toEqual(['run-setup-failed']);
    expect(await readdir(join(root.dir, 'project/runs'))).toEqual([]);
    expect(await engine.listRuns()).toEqual([]);
  });
});

describe('agent and stack steps before their build steps land', () => {
  async function startFeature(overrides?: Partial<Record<'agent', StepExecutor>>): Promise<RunHandle> {
    const scopeDoc = join(root.dir, 'scope.md');
    await writeFile(scopeDoc, '# Scope\n');
    const feature = createEngine({ projectRoot: fixtures, runsDir: join(root.dir, 'runs'), ...overrides ? { overrides: { executors: overrides } } : {} });
    const result = await feature.startRun({ pipeline: 'pipelines/feature-from-scope.yaml', inputs: { scope: scopeDoc }, repos: { frontend: a, backend: b } });
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    return result.handle;
  }

  it('runs agent steps through the SDK adapter and records summary, cost and turns', async () => {
    const prompts: string[] = [];
    const query: QueryFunction = async function* ({ prompt }) {
      prompts.push(prompt);
      const outputDir = /output dir (.+?):?$/m.exec(prompt)?.[1] ?? '';
      await writeFile(join(outputDir, 'scope.md'), '# scope');
      await writeFile(join(outputDir, 'slices.json'), JSON.stringify({ slices: [{ id: 'one', title: 'One', description: '' }] }));
      yield* scriptedSession('scoped it', { costUsd: 0.25, turns: 3 });
    };
    const handle = await startFeature({ agent: new AgentStepExecutor(query, {}) });
    const finished: EngineEvent[] = [];
    handle.subscribe(event => {
      if (event.type === 'StepFinished') {
        finished.push(event);
      }
    });
    const run = await handle.done;
    const details = await createEngine({ projectRoot: fixtures, runsDir: join(root.dir, 'runs') }).getRun(run.id);
    const scope = details?.steps.find(step => step.path === 'scope');
    expect(scope).toMatchObject({ status: 'succeeded', costUsd: 0.25, turns: 3 });
    expect(finished[0]).toMatchObject({ path: 'scope', costUsd: 0.25, turns: 3 });
    expect(await readFile(scope?.outputs['summary'] ?? '', 'utf8')).toBe('scoped it');
    expect(prompts[0]).toContain(`- input scope: ${join(root.dir, 'runs', run.id, 'inputs/scope.md')}`);
  });

  it('hands slice context to an agent sub-step as paths and stops the stack at a failing verify', async () => {
    const prompts: string[] = [];
    const fakeAgent: StepExecutor = {
      async execute(invocation) {
        if (invocation.kind === 'agent') {
          prompts.push(invocation.context.map(entry => `${entry.label}: ${entry.path}`).join('\n'));
        }
        await writeFile(join(invocation.outputDir, 'scope.md'), '# scope');
        await writeFile(join(invocation.outputDir, 'slices.json'), JSON.stringify({ slices: [{ id: 'one', title: 'One', description: '', repos: ['backend'] }] }));
        return { ok: true, finalMessage: 'done', durationMs: 1 };
      },
    };
    const run = await (await startFeature({ agent: fakeAgent })).done;
    const dir = join(root.dir, 'runs', run.id);
    // The temp repos have no npm scripts, so verify-backend fails slice 1.
    expect(run).toMatchObject({ status: 'failed', error: expect.stringMatching(/^slice 01-one: verify-backend: / ) as unknown });
    // A top-level node gets every repo's context; the slice lists only backend, so its sub-step gets backend's.
    expect(prompts[0]?.split('\n')[0]).toBe(`Context for repo backend: AGENTS.md: ${join(dir, 'pipeline/context/repos/backend/AGENTS.md')}`);
    expect(prompts[2]).toBe([
      `Context for repo backend: AGENTS.md: ${join(dir, 'pipeline/context/repos/backend/AGENTS.md')}`,
      `slice 1 of 1: One: ${join(dir, 'steps/build/01-one/implement/context/slice.json')}`,
      `all slices: ${join(dir, 'steps/slice/out/slices.json')}`,
      `step scope output scope: ${join(dir, 'steps/scope/out/scope.md')}`,
      `file context/code-style.md: ${join(dir, 'pipeline/context/code-style.md')}`,
    ].join('\n'));
    const reader = createEngine({ projectRoot: fixtures, runsDir: join(root.dir, 'runs') });
    expect((await reader.getRun(run.id))?.steps.map(s => `${s.path} ${s.status}`)).toEqual([
      'scope succeeded', 'slice succeeded', 'build failed',
      'build/01-one/implement succeeded', 'build/01-one/verify-backend failed', 'build/01-one/verify-frontend skipped',
      'report skipped',
    ]);
    expect((await reader.readContext(run.id, { step: 'build', slice: { index: 1 }, subStep: 'implement' }))?.map(file => [file.label, file.path])).toEqual([
      ['current slice', join(dir, 'steps/build/01-one/implement/context/slice.json')],
    ]);
  });
});
