// Pauses and resumes runs end to end on throwaway git repos (never a real user repo): a top-level
// pipeline of commands and a foreach stack, from this engine, another engine (another process)
// and after a restart.
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessTable } from '../config/engine-config.js';
import type { EngineEvent } from '../events/engine-event.js';
import { CommandStepExecutor } from '../execution/command-step-executor.js';
import type { StepExecutor } from '../execution/step-executor.js';
import type { StepInvocation } from '../execution/step-invocation.js';
import type { Run } from '../run/run.js';
import { git, tempRoot } from '../testing/temp-repos.js';
import type { TempRoot } from '../testing/temp-repos.js';
import { createEngine } from './engine.js';
import type { Engine, RunHandle, StartResult } from './engine.js';

const fixtures = fileURLToPath(new URL('../../fixtures/project', import.meta.url));

const SLICES = [
  { id: 'model', title: 'Model', description: 'The data model.', repos: ['a'] },
  { id: 'api', title: 'API', description: 'Both repos.' },
  { id: 'ui', title: 'UI', description: 'Only b.', repos: ['b'] },
];

let root: TempRoot;
let a: string;
let b: string;
let project: string;
/** Runs before a command node executes; the node is named by its storage path. */
let before: (node: string) => Promise<void>;

beforeEach(async () => {
  root = await tempRoot('limnos-pause-');
  a = await root.repo('a');
  b = await root.repo('b');
  project = join(root.dir, 'project');
  await mkdir(join(project, 'pipelines'), { recursive: true });
  for (const file of ['command-demo.yaml', 'stack-demo.yaml']) {
    await copyFile(join(fixtures, 'pipelines', file), join(project, 'pipelines', file));
  }
  await writeFile(join(project, 'brief.md'), '# Brief\n');
  before = () => Promise.resolve();
});

afterEach(async () => {
  await root.remove();
});

/** The real command executor, with the test's hook before each node. */
const commands: StepExecutor = {
  async execute(invocation: StepInvocation, sink, signal) {
    await before(nodeOf(invocation));
    return new CommandStepExecutor().execute(invocation, sink, signal);
  },
};

/** An agent that "slices" by writing the slice list. */
const slicer: StepExecutor = {
  async execute(invocation) {
    await writeFile(join(invocation.outputDir, 'slices.json'), JSON.stringify({ slices: SLICES }));
    return { ok: true, finalMessage: 'sliced', durationMs: 1 };
  },
};

/** `…/steps/build/01-model/implement/out` → `build/01-model/implement`. */
function nodeOf(invocation: StepInvocation): string {
  return invocation.outputDir.split('/steps/')[1]?.replace(/\/out$/, '') ?? '';
}

/** An engine as one process sees it; `pid` tells two "processes" apart. */
function engineAs(pid = process.pid, alive: (pid: number) => boolean = () => true): Engine {
  const processes: ProcessTable = { self: { pid, host: 'test-host' }, isAlive: alive };
  return createEngine({ projectRoot: project, runsDir: join(project, 'runs'), overrides: { executors: { command: commands, agent: slicer }, processes } });
}

function handleOf(result: StartResult): RunHandle {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  return result.handle;
}

async function start(engine: Engine, pipeline = 'command-demo'): Promise<RunHandle> {
  return handleOf(await engine.startRun({ pipeline: `pipelines/${pipeline}.yaml`, inputs: pipeline === 'command-demo' ? { brief: 'brief.md' } : {}, repos: { a, b } }));
}

async function follow(handle: RunHandle): Promise<{ run: Run; events: EngineEvent[] }> {
  const events: EngineEvent[] = [];
  handle.subscribe(event => events.push(event));
  return { run: await handle.done, events };
}

async function statuses(engine: Engine, runId: string): Promise<string[]> {
  return ((await engine.getRun(runId))?.steps ?? []).map(step => `${step.path} ${step.status}`);
}

async function journal(runId: string): Promise<EngineEvent[]> {
  const text = await readFile(join(project, 'runs', runId, 'events.jsonl'), 'utf8');
  return text.trimEnd().split('\n').map(line => JSON.parse(line) as EngineEvent);
}

function expectContinuous(events: readonly EngineEvent[]): void {
  expect(events.map(event => event.seq)).toEqual(events.map((_, i) => i + 1));
}

/** Pauses `engine`'s run (or, with `from`, asks through another engine) while `node` executes. */
function pauseDuring(node: string, runId: () => string, from: () => Engine): void {
  before = async current => {
    if (current === node) {
      const result = await from().pauseRun(runId());
      expect(result.ok).toBe(true);
    }
  };
}

describe('pausing a run', () => {
  it('lets the current step finish, then pauses with the rest pending', async () => {
    const engine = engineAs();
    let id = '';
    pauseDuring('list', () => id, () => engine);
    const handle = await start(engine);
    id = handle.runId;
    const { run, events } = await follow(handle);

    expect(run).toMatchObject({ status: 'paused', pausedBefore: 'write-b' });
    expect(run.durationMs).toBeGreaterThanOrEqual(0);
    expect(run.finishedAt).toBeUndefined();
    expect(await statuses(engine, id)).toEqual(['write-a succeeded', 'list succeeded', 'write-b pending', 'check pending']);
    expect(events.filter(e => ['PauseRequested', 'StepFinished', 'RunPaused'].includes(e.type)).map(e => `${e.type}${'path' in e ? ` ${e.path}` : ''}`))
      .toEqual(['StepFinished write-a', 'PauseRequested', 'StepFinished list', 'RunPaused']);
    expectContinuous(await journal(id));
    expect(existsSync(join(project, 'runs', id, 'pause-request.json'))).toBe(false);
    expect((await engine.listRuns())[0]).toMatchObject({ status: 'paused', pausedBefore: 'write-b' });
    // The list step's output is there; write-b has not touched b.
    expect(git(a, 'log', '--format=%s', `limnos/${id}/run`).split('\n')[0]).toBe('limnos(write-a): changes from step write-a');
    expect(git(b, 'log', '--format=%s', `limnos/${id}/run`)).toBe('initial');
  });

  it('shows a pending request on the running run, and withdrawing it lets the run finish', async () => {
    const engine = engineAs();
    let id = '';
    const seen: unknown[] = [];
    before = async node => {
      if (node === 'list') {
        await engine.pauseRun(id);
        const details = await engine.getRun(id);
        seen.push(details?.pauseRequest !== undefined, (await engine.listRuns())[0]?.pauseRequested);
        await engine.cancelPause(id);
      }
    };
    const handle = await start(engine);
    id = handle.runId;
    const { run, events } = await follow(handle);
    expect(seen).toEqual([true, true]);
    expect(run.status).toBe('succeeded');
    expect(events.filter(e => e.type.startsWith('Pause')).map(e => e.type)).toEqual(['PauseRequested', 'PauseCancelled']);
  });

  it('finishes normally when the request comes during the last step', async () => {
    const engine = engineAs();
    let id = '';
    pauseDuring('check', () => id, () => engine);
    const handle = await start(engine);
    id = handle.runId;
    const { run, events } = await follow(handle);
    expect(run.status).toBe('succeeded');
    expect(events.map(e => e.type)).not.toContain('RunPaused');
    expect(events.at(-1)?.type).toBe('RunFinished');
    expect(existsSync(join(project, 'runs', id, 'pause-request.json'))).toBe(false);
    expect(await statuses(engine, id)).toEqual(['write-a succeeded', 'list succeeded', 'write-b succeeded', 'check succeeded']);
  });

  it('reaches a run another process executes, through the request file', async () => {
    const runner = engineAs(1001);
    const ui = engineAs(1002);
    let id = '';
    pauseDuring('write-a', () => id, () => ui);
    const handle = await start(runner);
    id = handle.runId;
    const { run, events } = await follow(handle);
    expect(run).toMatchObject({ status: 'paused', pausedBefore: 'list' });
    // Only the executing process publishes, so the journal stays numbered without gaps.
    expect(events.map(e => e.type)).toContain('PauseRequested');
    expectContinuous(await journal(id));
  });

  it('refuses a run that is not running', async () => {
    const engine = engineAs();
    const { run } = await follow(await start(engine));
    const pause = await engine.pauseRun(run.id);
    expect(pause.ok ? [] : pause.errors.map(e => e.code)).toEqual(['invalid-run-state']);
    const resume = await engine.resumeRun(run.id);
    expect(resume.ok ? [] : resume.errors.map(e => e.code)).toEqual(['invalid-run-state']);
    const missing = await engine.pauseRun('20261228-0000-fff');
    expect(missing.ok ? [] : missing.errors.map(e => e.code)).toEqual(['unknown-run']);
  });
});

describe('resuming a paused run', () => {
  async function paused(engine: Engine, at = 'list'): Promise<Run> {
    let id = '';
    pauseDuring(at, () => id, () => engine);
    const handle = await start(engine);
    id = handle.runId;
    const { run } = await follow(handle);
    before = () => Promise.resolve();
    expect(run.status).toBe('paused');
    return run;
  }

  it('continues in place to completion: same id, branches and journal', async () => {
    const engine = engineAs();
    const first = await paused(engine);
    const { run, events } = await follow(handleOf(await engine.resumeRun(first.id)));

    expect(run).toMatchObject({ id: first.id, status: 'succeeded' });
    expect(run.pausedBefore).toBeUndefined();
    expect(events[0]).toMatchObject({ type: 'RunResumed', before: 'write-b' });
    expect(events.filter(e => e.type === 'StepStarted').map(e => 'path' in e ? e.path : '')).toEqual(['write-b', 'check']);
    expect(await statuses(engine, run.id)).toEqual(['write-a succeeded', 'list succeeded', 'write-b succeeded', 'check succeeded']);
    expectContinuous(await journal(run.id));
    // write-b read list's output from before the pause.
    expect(git(b, 'show', `limnos/${run.id}/run:listed.txt`)).toContain('note.txt');
    expect(run.durationMs).toBeGreaterThanOrEqual(first.durationMs ?? 0);
  });

  it('resumes from a fresh engine (a restart) and records the new owner', async () => {
    const first = await paused(engineAs(2001));
    const restarted = engineAs(2002);
    const { run } = await follow(handleOf(await restarted.resumeRun(first.id)));
    expect(run).toMatchObject({ status: 'succeeded', owner: { pid: 2002 } });
    expectContinuous(await journal(run.id));
    expect(git(b, 'log', '--format=%s', `limnos/${run.id}/run`).split('\n')[0]).toBe('limnos(write-b): changes from step write-b');
  });

  it('is left alone by orphan recovery, even when its owner is gone', async () => {
    const first = await paused(engineAs(3001));
    const recovered = await engineAs(3002, pid => pid !== 3001).recoverOrphanedRuns();
    expect(recovered).toEqual([]);
    expect((await engineAs().getRun(first.id))?.run.status).toBe('paused');
  });

  it('can be rerun from its next step instead, like a failed run', async () => {
    const engine = engineAs();
    const first = await paused(engine);
    const { run } = await follow(handleOf(await engine.rerun({ parent: first.id, from: { step: 'write-b' } })));
    expect(run).toMatchObject({ status: 'succeeded', parent: first.id });
    expect(await statuses(engine, run.id)).toEqual(['write-a reused', 'list reused', 'write-b succeeded', 'check succeeded']);
    expect((await engine.getRun(first.id))?.run.status).toBe('paused');
  });

  it('lets exactly one of two concurrent resumes from one engine run it', async () => {
    const engine = engineAs();
    const first = await paused(engine);
    const results = await Promise.all([engine.resumeRun(first.id), engine.resumeRun(first.id)]);
    expect(results.map(r => r.ok ? 'ok' : r.errors.map(e => e.code).join()).sort()).toEqual(['invalid-run-state', 'ok']);
    const { run } = await follow(handleOf(results.find(r => r.ok) ?? results[0]));
    expect(run.status).toBe('succeeded');
    expectContinuous(await journal(run.id));
    expect(existsSync(join(project, 'runs', run.id, 'claim.json'))).toBe(false);
  });

  it('lets exactly one of two concurrent resumes from two processes run it', async () => {
    const first = await paused(engineAs(4001));
    const results = await Promise.all([engineAs(4002).resumeRun(first.id), engineAs(4003).resumeRun(first.id)]);
    expect(results.map(r => r.ok ? 'ok' : r.errors.map(e => e.code).join()).sort()).toEqual(['invalid-run-state', 'ok']);
    const { run } = await follow(handleOf(results.find(r => r.ok) ?? results[0]));
    expect(run.status).toBe('succeeded');
    expectContinuous(await journal(run.id));
  });

  it('clears a pause request left over from before the pause, so the run completes', async () => {
    const engine = engineAs();
    const first = await paused(engine);
    await writeFile(join(project, 'runs', first.id, 'pause-request.json'), JSON.stringify({ requestedAt: new Date().toISOString() }));
    const { run } = await follow(handleOf(await engine.resumeRun(first.id)));
    expect(run.status).toBe('succeeded');
    expect(existsSync(join(project, 'runs', first.id, 'pause-request.json'))).toBe(false);
  });

  it('leaves the run paused when its workspace can not be taken up (a deleted run branch)', async () => {
    const engine = engineAs();
    const first = await paused(engine);
    const worktree = first.repos['a']?.worktree ?? '';
    git(worktree, 'checkout', '-q', '--detach');
    git(a, 'branch', '-D', `limnos/${first.id}/run`);
    const result = await engine.resumeRun(first.id);
    expect(result.ok ? [] : result.errors.map(e => e.code)).toEqual(['run-setup-failed']);
    expect((await engine.getRun(first.id))?.run.status).toBe('paused');
    expect(existsSync(join(project, 'runs', first.id, 'claim.json'))).toBe(false);
  });
});

describe('cancelling a paused run', () => {
  async function paused(engine: Engine): Promise<Run> {
    let id = '';
    pauseDuring('list', () => id, () => engine);
    const handle = await start(engine);
    id = handle.runId;
    const { run } = await follow(handle);
    before = () => Promise.resolve();
    expect(run.status).toBe('paused');
    return run;
  }

  it('skips the pending nodes and fails the run as cancelled, with a continuous journal', async () => {
    const first = await paused(engineAs(5001));
    const result = await engineAs(5002).cancelRun(first.id);
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    expect(result.run).toMatchObject({ id: first.id, status: 'failed', error: 'the run was cancelled' });
    expect(result.run.pausedBefore).toBeUndefined();
    const engine = engineAs();
    expect(await statuses(engine, first.id)).toEqual(['write-a succeeded', 'list succeeded', 'write-b skipped', 'check skipped']);
    expect((await engine.getRun(first.id))?.run.status).toBe('failed');
    const events = await journal(first.id);
    expectContinuous(events);
    expect(events.at(-1)).toMatchObject({ type: 'RunFailed', error: 'the run was cancelled' });
    const resume = await engine.resumeRun(first.id);
    expect(resume.ok ? [] : resume.errors.map(e => e.code)).toEqual(['invalid-run-state']);
  });

  it('refuses a running run and an unknown run', async () => {
    const engine = engineAs();
    let id = '';
    let refused: string[] = [];
    before = async node => {
      if (node === 'list') {
        const result = await engine.cancelRun(id);
        refused = result.ok ? [] : result.errors.map(e => e.code);
      }
    };
    const handle = await start(engine);
    id = handle.runId;
    const { run } = await follow(handle);
    expect(refused).toEqual(['invalid-run-state']);
    expect(run.status).toBe('succeeded');
    const missing = await engine.cancelRun('20261228-0000-fff');
    expect(missing.ok ? [] : missing.errors.map(e => e.code)).toEqual(['unknown-run']);
  });
});

describe('pausing a stack', () => {
  async function pausedStack(engine: Engine, during: string): Promise<Run> {
    let id = '';
    pauseDuring(during, () => id, () => engine);
    const handle = await start(engine, 'stack-demo');
    id = handle.runId;
    const { run } = await follow(handle);
    before = () => Promise.resolve();
    return run;
  }

  it('pauses between sub-steps of a slice and resumes on the open slice branch', async () => {
    const engine = engineAs();
    const first = await pausedStack(engine, 'build/02-api/implement');
    expect(first).toMatchObject({ status: 'paused', pausedBefore: 'build/02-api/check' });
    expect(await statuses(engine, first.id)).toEqual([
      'prepare succeeded', 'slice succeeded', 'build pending',
      'build/01-model/implement succeeded', 'build/01-model/check succeeded',
      'build/02-api/implement succeeded', 'build/02-api/check pending',
      'build/03-ui/implement pending', 'build/03-ui/check pending', 'report pending',
    ]);

    const { run, events } = await follow(handleOf(await engineAs(4242).resumeRun(first.id)));
    expect(run.status).toBe('succeeded');
    expect(events.filter(e => e.type === 'StepStarted').map(e => 'path' in e ? e.path : '')).toEqual(['build', 'build/02-api/check', 'build/03-ui/implement', 'build/03-ui/check', 'report']);
    // The half-done slice kept its branch; the next slice stacked on it.
    const branch = (key: string) => `limnos/${run.id}/${key}`;
    expect(git(b, 'log', '--format=%s', branch('03-ui')).split('\n')).toEqual([
      'limnos(build/03-ui): changes from implement', 'limnos(build/02-api): changes from implement', 'initial',
    ]);
    const notes = await engine.readOutput(run.id, { step: 'report' }, 'notes');
    expect(notes?.trim().split('\n')).toEqual([`1 ${branch('01-model')}`, `2 ${branch('02-api')}`, `3 ${branch('03-ui')}`]);
    expectContinuous(await journal(run.id));
  });

  it('pauses between slices, and a rerun from the next slice works from the paused run', async () => {
    const engine = engineAs();
    const first = await pausedStack(engine, 'build/01-model/check');
    expect(first).toMatchObject({ status: 'paused', pausedBefore: 'build/02-api/implement' });
    const { run } = await follow(handleOf(await engine.rerun({ parent: first.id, from: { step: 'build', slice: { index: 2 } } })));
    expect(run.status).toBe('succeeded');
    expect((await statuses(engine, run.id)).slice(0, 5)).toEqual([
      'prepare reused', 'slice reused', 'build succeeded', 'build/01-model/implement reused', 'build/01-model/check reused',
    ]);
  });
});
