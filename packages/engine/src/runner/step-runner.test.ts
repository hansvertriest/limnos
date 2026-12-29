import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ContextResolver } from '../context/context-resolver.js';
import type { EngineEvent } from '../events/engine-event.js';
import { EventBus } from '../events/event-bus.js';
import type { ExecutionScope } from '../execution/execution-scope.js';
import { ExecutorRegistry } from '../execution/step-executor.js';
import type { StepExecutor } from '../execution/step-executor.js';
import type { StepInvocation } from '../execution/step-invocation.js';
import { Fingerprinter } from '../fingerprint/fingerprinter.js';
import { OutputCollector } from '../output/output-collector.js';
import type { AgentStep, CommandStep } from '../schema/pipeline-schema.js';
import { RunStore } from '../store/run-store.js';
import { TemplateEngine } from '../template/template-engine.js';
import type { CommitOutcome } from '../workspace/run-workspace.js';
import { StepRunner } from './step-runner.js';
import type { NodeRequest } from './step-runner.js';

let dir: string;
let store: RunStore;
let runId: string;
let events: EngineEvent[];
let invocations: StepInvocation[];
let bus: EventBus;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-step-'));
  store = new RunStore(join(dir, 'runs'));
  runId = await store.createRun();
  bus = new EventBus();
  events = [];
  invocations = [];
  bus.subscribe(event => events.push(event));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** An executor that writes the given output files and reports `ok`. */
function fakeExecutor(files: Record<string, string>, ok = true): StepExecutor {
  return {
    async execute(invocation, sink) {
      invocations.push(invocation);
      sink.log('stdout', 'working\n');
      for (const [file, content] of Object.entries(files)) {
        await writeFile(join(invocation.outputDir, file), content);
      }
      return ok ? { ok: true, exitCode: 0, durationMs: 3 } : { ok: false, exitCode: 2, error: 'the command exited with code 2', durationMs: 3 };
    },
  };
}

function runner(executor?: StepExecutor): StepRunner {
  return new StepRunner(
    new ExecutorRegistry(executor !== undefined ? { command: executor } : {}),
    new ContextResolver(store), new TemplateEngine(), new OutputCollector(store), new Fingerprinter(new TemplateEngine()), store, bus,
  );
}

const command: CommandStep = {
  kind: 'command', id: 'list', run: 'ls > {{outputDir}}/files.txt', cwd: 'a', env: { STEP: '1' },
  outputs: [{ name: 'files', file: 'files.txt' }], git: { commit: 'auto' }, onFailure: 'stop',
};

function request(step: NodeRequest['step'], commit: CommitOutcome = { ok: true, commits: { a: 'sha1' } }): NodeRequest {
  const scope: ExecutionScope = {
    runId, workspace: join(dir, 'ws'), nodeRepos: ['a'], inputs: {}, outputs: {}, outputDir: '',
    repos: { a: { name: 'a', path: '/a', base: 'main', baseSha: 'abc', worktree: join(dir, 'ws/a'), branch: `limnos/${runId}/run` } },
  };
  return {
    step, node: { step: step.id }, scope, order: 1,
    workspace: { commitStep: () => Promise.resolve(commit), replay: () => Promise.resolve({ replayed: {}, conflicts: [] }), abortReplay: () => Promise.resolve() },
    pipeline: { defaults: { permissionMode: 'acceptEdits' }, env: { PIPE: 'p', STEP: '0' }, steps: [], inputs: {} },
  };
}

describe('StepRunner', () => {
  it('runs a node through its whole sequence and records it', async () => {
    const stepRun = await runner(fakeExecutor({ 'files.txt': 'x' })).run(request(command));
    const out = join(store.runDir(runId), 'steps/list/out');
    expect(stepRun).toMatchObject({ path: 'list', kind: 'command', status: 'succeeded', order: 1, exitCode: 0, outputs: { files: join(out, 'files.txt') }, commits: { a: 'sha1' } });
    expect(await store.readStepRun(runId, 'list')).toEqual(stepRun);
    expect(stepRun.repos).toBeUndefined();
    expect(stepRun.fingerprint?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(invocations[0]).toMatchObject({ kind: 'command', command: `ls > ${out}/files.txt`, cwd: join(dir, 'ws/a'), env: { PIPE: 'p', STEP: '1' }, outputDir: out });
    expect(await readFile(join(store.runDir(runId), 'steps/list/stdout.log'), 'utf8')).toBe('working\n');
    expect(events.map(e => e.type)).toEqual(['StepStarted', 'Log', 'StepFinished']);
  });

  it('writes each status before publishing its event (r8)', async () => {
    const statuses: string[] = [];
    bus.subscribe(event => {
      if (event.type === 'StepStarted' || event.type === 'StepFinished') {
        void store.readStepRun(runId, 'list').then(s => statuses.push(`${event.type}:${s?.status}`));
      }
    });
    await runner(fakeExecutor({ 'files.txt': 'x' })).run(request(command));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(statuses).toEqual(['StepStarted:running', 'StepFinished:succeeded']);
  });

  it('fails when the executor fails, keeping the exit code', async () => {
    const stepRun = await runner(fakeExecutor({}, false)).run(request(command));
    expect(stepRun).toMatchObject({ status: 'failed', exitCode: 2, error: 'the command exited with code 2' });
    expect(stepRun.fingerprint).toBeDefined();
    expect(events.at(-1)).toMatchObject({ type: 'StepFailed', path: 'list' });
  });

  it('fails when a declared output is missing or the commit policy fails', async () => {
    expect((await runner(fakeExecutor({})).run(request(command))).error).toBe('output `files`: `files.txt` was not produced');
    const policy = await runner(fakeExecutor({ 'files.txt': 'x' })).run(request(command, { ok: false, error: 'changed files' }));
    expect(policy).toMatchObject({ status: 'failed', error: 'changed files' });
  });

  it('fails a step clearly when no executor is registered for its kind', async () => {
    const agent = { kind: 'agent', id: 'scope', prompt: 'p', context: [], outputs: [], git: { commit: 'none' }, onFailure: 'stop' } as unknown as AgentStep;
    const stepRun = await runner(fakeExecutor({})).run(request(agent));
    expect(stepRun.status).toBe('failed');
    expect(stepRun.error).toMatch(/^agent executor not available/);
    // An agent node records the repos whose context it gets; a command node records none.
    expect(stepRun.repos).toEqual(['a']);
    expect((await store.readStepRun(runId, 'scope'))?.repos).toEqual(['a']);
  });

  it('reuses a parent\'s node: copies it, marks it reused and warns only when its fingerprint changed', async () => {
    // The parent ran the step; this run reuses it.
    const parentId = runId;
    const parentRun = await runner(fakeExecutor({ 'files.txt': 'a b' })).run(request(command));
    runId = await store.createRun();
    events = [];
    const same = await runner().reuse(request(command), parentRun, parentId);
    expect(same.warning).toBeUndefined();
    expect(same.stepRun).toMatchObject({ status: 'reused', reusedFrom: parentId, fingerprint: parentRun.fingerprint, commits: { a: 'sha1' } });
    expect(same.stepRun.outputs['files']).toBe(join(store.runDir(runId), 'steps/list/out/files.txt'));
    expect(await readFile(same.stepRun.outputs['files'] ?? '', 'utf8')).toBe('a b');
    expect((await store.readStepRun(runId, 'list'))?.status).toBe('reused');
    expect(events.map(e => e.type)).toEqual(['StepReused']);

    events = [];
    const changed = await runner().reuse(request({ ...command, env: { STEP: '2' } }), parentRun, parentId);
    expect(changed.warning).toBe(`reused step \`list\` changed since run ${parentId}: definition, settings`);
    expect(events.at(-1)).toMatchObject({ type: 'Warning', path: 'list', changed: ['definition', 'settings'] });
    // The parent's fingerprint is kept: it is what produced the outputs.
    expect(changed.stepRun.fingerprint).toEqual(parentRun.fingerprint);
  });
});
