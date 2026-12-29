import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineEvent } from '../events/engine-event.js';
import { EventBus } from '../events/event-bus.js';
import type { ExecutionScope } from '../execution/execution-scope.js';
import type { StepRun } from '../run/step-run.js';
import type { CommandStep, StackStep } from '../schema/pipeline-schema.js';
import { RunStore } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { NodePath } from '../step-path/step-path.js';
import type { CommitOutcome, CommitPolicy, RunWorkspace } from '../workspace/run-workspace.js';
import { StackRunner } from './stack-runner.js';
import type { ReusedNodes } from './stack-runner.js';
import type { NodeRequest, ReuseResult } from './step-runner.js';

let dir: string;
let store: RunStore;
let runId: string;
let events: EngineEvent[];
let bus: EventBus;
let requests: NodeRequest[];
let reusedRequests: NodeRequest[];
let commits: { node: string; allowed: readonly string[] | undefined }[];
let opened: { key: string; repos: readonly string[] | undefined }[];

const slices = [
  { id: 'model', title: 'Model', description: 'm', repos: ['a'] },
  { id: 'api', title: 'API', description: 'a' },
  { id: 'ui', title: 'UI', description: 'u', repos: ['b'] },
];

const sub = (id: string): CommandStep => ({ kind: 'command', id, run: 'x', cwd: 'workspace', outputs: [], git: { commit: 'auto' }, onFailure: 'stop' });
const stack: StackStep = { kind: 'stack', id: 'build', foreach: { slices: { step: 'slice', output: 'slices' } }, steps: [sub('implement'), sub('verify')], onFailure: 'stop' };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-stack-'));
  store = new RunStore(join(dir, 'runs'));
  runId = await store.createRun();
  bus = new EventBus();
  events = [];
  requests = [];
  reusedRequests = [];
  commits = [];
  opened = [];
  bus.subscribe(event => events.push(event));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A step runner that records each request, "commits" through the given workspace and fails `failAt`. */
function fakeSteps(failAt?: string) {
  return {
    async run(request: NodeRequest): Promise<StepRun> {
      requests.push(request);
      const path = stepPathCodec.format(request.node, 'storage');
      await request.workspace.commitStep(request.node, 'auto');
      const ok = path !== failAt;
      const stepRun: StepRun = {
        path, kind: 'command', status: ok ? 'succeeded' : 'failed', order: request.order, costUsd: 0.5, tokens: { input: 1, output: 2 },
        outputs: ok ? { summary: `/${path}/summary.md` } : {}, commits: {}, ...ok ? {} : { error: 'boom' },
      };
      await store.writeStepRun(runId, stepRun);
      return stepRun;
    },
    async reuse(request: NodeRequest, parent: StepRun, parentRunId: string): Promise<ReuseResult> {
      reusedRequests.push(request);
      const stepRun: StepRun = { ...parent, status: 'reused', order: request.order, reusedFrom: parentRunId };
      await store.writeStepRun(runId, stepRun);
      return { stepRun, ...parent.path.endsWith('verify') ? { warning: `changed ${parent.path}` } : {} };
    },
  };
}

const workspace: Pick<RunWorkspace, 'openSlice' | 'commitStep' | 'sliceBranch' | 'replay' | 'abortReplay'> = {
  replay: () => Promise.resolve({ replayed: {}, conflicts: [] }),
  abortReplay: () => Promise.resolve(),
  sliceBranch: node => ({ branch: `limnos/r/${stepPathCodec.sliceKey(node.slice)}`, repos: ['a'] }),
  openSlice: (node, repos) => {
    const key = stepPathCodec.sliceKey(node.slice);
    opened.push({ key, repos });
    return Promise.resolve({ branch: `limnos/r/${key}`, repos: repos ?? ['a', 'b'] });
  },
  commitStep: (node: NodePath, _policy: CommitPolicy, allowed?: readonly string[]): Promise<CommitOutcome> => {
    commits.push({ node: stepPathCodec.format(node, 'storage'), allowed });
    return Promise.resolve({ ok: true, commits: {} });
  },
};

async function scope(list: unknown = { slices }): Promise<ExecutionScope> {
  const file = await store.writeOutputFile(runId, 'slice', 'slices.json', JSON.stringify(list));
  return { runId, workspace: '/ws', repos: {}, nodeRepos: [], inputs: {}, outputs: { slice: { slices: file } }, outputDir: '' };
}

function run(steps = fakeSteps(), list?: unknown, reused?: ReusedNodes) {
  return scope(list).then(s => new StackRunner(steps, store, bus).run({
    stack, scope: s, workspace, pipeline: { defaults: { permissionMode: 'acceptEdits' }, steps: [], inputs: {} }, order: 2, ...reused !== undefined ? { reused } : {},
  }));
}

/** The parent's state of the given nodes. */
function parentNodes(...paths: string[]): ReusedNodes {
  return {
    parent: 'p',
    nodes: new Map(paths.map(path => [path, { path, kind: path === 'build' ? 'stack' : 'command', status: 'succeeded', order: 0, outputs: { summary: `/p/${path}/summary.md` }, commits: {} }])),
  };
}

describe('StackRunner', () => {
  it('runs every sub-step once per slice, in order, each slice on its own branch', async () => {
    const { stepRun, outputs } = await run();
    expect(stepRun).toMatchObject({ path: 'build', kind: 'stack', status: 'succeeded', order: 2, costUsd: 3, tokens: { input: 6, output: 12 } });
    expect(requests.map(r => stepPathCodec.format(r.node, 'storage'))).toEqual([
      'build/01-model/implement', 'build/01-model/verify', 'build/02-api/implement', 'build/02-api/verify', 'build/03-ui/implement', 'build/03-ui/verify',
    ]);
    expect(opened).toEqual([{ key: '01-model', repos: ['a'] }, { key: '02-api', repos: undefined }, { key: '03-ui', repos: ['b'] }]);
    // Commits are restricted to the repos each slice applies to.
    expect(commits.map(c => `${c.node} ${c.allowed?.join(',') ?? ''}`)).toEqual([
      'build/01-model/implement a', 'build/01-model/verify a', 'build/02-api/implement a,b', 'build/02-api/verify a,b', 'build/03-ui/implement b', 'build/03-ui/verify b',
    ]);
    // Each sub-node's scope carries the slice's repos as its node repos; a slice listing none gets all.
    expect(requests.map(r => r.scope.nodeRepos.join(','))).toEqual(['a', 'a', 'a,b', 'a,b', 'b', 'b']);
    // The stack exposes each output as the list across slices.
    expect(outputs['summary']).toEqual(requests.map(r => `/${stepPathCodec.format(r.node, 'storage')}/summary.md`));
  });

  it('gives each node the slice, its branch, the slice list and the earlier slices\' outputs', async () => {
    await run();
    const verify = requests[3];
    expect(verify?.scope.slice).toMatchObject({
      slice: slices[1], position: { index: 2, total: 3, id: 'api' }, branch: 'limnos/r/02-api', slicesFile: join(store.runDir(runId), 'steps/slice/out/slices.json'),
      previous: [{ implement: { summary: '/build/01-model/implement/summary.md' }, verify: { summary: '/build/01-model/verify/summary.md' } }],
    });
    // A later sub-step sees the earlier sub-steps of its own slice.
    expect(verify?.scope.outputs['implement']).toEqual({ summary: '/build/02-api/implement/summary.md' });
    expect(requests[2]?.scope.outputs['implement']).toBeUndefined();
  });

  it('sorts the sub-nodes between the stack and the next step', async () => {
    await run();
    const nodes = await store.readStepRuns(runId);
    expect(nodes.map(n => n.path)).toEqual(['build', ...requests.map(r => stepPathCodec.format(r.node, 'storage'))]);
    expect(nodes.every(n => n.order >= 2 && n.order < 3)).toBe(true);
  });

  it('stops at the first failed node and skips the rest of the stack', async () => {
    const { stepRun, outputs } = await run(fakeSteps('build/02-api/implement'));
    expect(stepRun).toMatchObject({ status: 'failed', error: 'slice 02-api: implement: boom' });
    expect(outputs).toEqual({});
    const statuses = (await store.readStepRuns(runId)).map(n => `${n.path} ${n.status}`);
    expect(statuses).toEqual([
      'build failed',
      'build/01-model/implement succeeded', 'build/01-model/verify succeeded',
      'build/02-api/implement failed', 'build/02-api/verify skipped',
      'build/03-ui/implement skipped', 'build/03-ui/verify skipped',
    ]);
    const sliceEvents = events.filter(e => e.type.startsWith('Slice') || ('path' in e && e.path === 'build')).map(e => `${e.type} ${'path' in e ? e.path ?? '' : ''}`);
    expect(sliceEvents).toEqual([
      'StepStarted build', 'SliceStarted build/01-model', 'SliceFinished build/01-model', 'SliceStarted build/02-api', 'SliceFailed build/02-api', 'StepFailed build',
    ]);
  });

  it('opens no slice branch and skips every node when the run is already cancelled', async () => {
    const abort = new AbortController();
    abort.abort();
    const s = await scope();
    const { stepRun } = await new StackRunner(fakeSteps(), store, bus).run({
      stack, scope: s, workspace, pipeline: { defaults: { permissionMode: 'acceptEdits' }, steps: [], inputs: {} }, order: 2, signal: abort.signal,
    });
    expect(stepRun).toMatchObject({ status: 'failed', error: 'slice 01-model: cancelled' });
    expect(opened).toEqual([]);
    expect(requests).toEqual([]);
    const statuses = (await store.readStepRuns(runId)).filter(n => n.path !== 'build').map(n => n.status);
    expect(statuses).toEqual(Array(6).fill('skipped'));
  });

  it('cancels instead of pausing when a cancel arrives while a pause is pending between sub-steps', async () => {
    const abort = new AbortController();
    const steps = fakeSteps();
    const cancelling = {
      ...steps,
      async run(request: NodeRequest): Promise<StepRun> {
        const stepRun = await steps.run(request);
        abort.abort();
        return stepRun;
      },
    };
    const s = await scope();
    const result = await new StackRunner(cancelling, store, bus).run({
      stack, scope: s, workspace, pipeline: { defaults: { permissionMode: 'acceptEdits' }, steps: [], inputs: {} }, order: 2, signal: abort.signal,
      pause: { requested: () => Promise.resolve(true), target: () => Promise.resolve(undefined), finished: () => undefined, missing: () => undefined },
    });
    expect(result.pausedBefore).toBeUndefined();
    expect(result.stepRun).toMatchObject({ status: 'failed', error: 'slice 01-model: cancelled' });
    const statuses = (await store.readStepRuns(runId)).filter(n => n.path.startsWith('build/01')).map(n => `${n.path} ${n.status}`);
    expect(statuses).toEqual(['build/01-model/implement succeeded', 'build/01-model/verify skipped']);
  });

  it('fails clearly when the slice list is missing or invalid', async () => {
    const { stepRun } = await run(fakeSteps(), { slices: [] });
    expect(stepRun.status).toBe('failed');
    expect(stepRun.error).toMatch(/^foreach: invalid slice list/);
    expect(requests).toEqual([]);
  });

  it('writes the stack status before publishing its events (r8)', async () => {
    const seen: string[] = [];
    bus.subscribe(event => {
      if (event.type === 'StepStarted' || event.type === 'StepFinished') {
        void store.readStepRun(runId, 'build').then(s => seen.push(`${event.type}:${s?.status}`));
      }
    });
    await run();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(seen.filter(s => s.startsWith('StepStarted:running') || s.startsWith('StepFinished:succeeded'))).toEqual(['StepStarted:running', 'StepFinished:succeeded']);
  });

  it('reuses the slices before the point and runs the rest on top', async () => {
    const { stepRun, outputs, warnings } = await run(fakeSteps(), undefined, parentNodes('build/01-model/implement', 'build/01-model/verify'));
    expect(reusedRequests.map(r => stepPathCodec.format(r.node, 'storage'))).toEqual(['build/01-model/implement', 'build/01-model/verify']);
    expect(reusedRequests[1]?.scope.slice?.branch).toBe('limnos/r/01-model');
    expect(reusedRequests[1]?.scope.outputs['implement']).toEqual({ summary: '/p/build/01-model/implement/summary.md' });
    expect(opened.map(o => o.key)).toEqual(['02-api', '03-ui']);
    // The first rebuilt slice sees the reused slice's outputs as the earlier ones.
    expect(requests[0]?.scope.slice?.previous).toEqual([{ implement: { summary: '/p/build/01-model/implement/summary.md' }, verify: { summary: '/p/build/01-model/verify/summary.md' } }]);
    expect(outputs['summary']?.[0]).toBe('/p/build/01-model/implement/summary.md');
    // Only the nodes that ran count towards the stack's cost.
    expect(stepRun).toMatchObject({ status: 'succeeded', costUsd: 2 });
    expect(warnings).toEqual(['changed build/01-model/verify']);
    expect((await store.readStepRuns(runId)).map(n => `${n.path} ${n.status}`).slice(0, 3)).toEqual(['build succeeded', 'build/01-model/implement reused', 'build/01-model/verify reused']);
    expect(events.filter(e => e.type === 'SliceStarted').map(e => 'path' in e && e.path)).toEqual(['build/02-api', 'build/03-ui']);
  });

  it('reuses the whole stack when the stack itself is among the reused nodes', async () => {
    const all = ['build', ...['01-model', '02-api', '03-ui'].flatMap(key => [`build/${key}/implement`, `build/${key}/verify`])];
    const { stepRun, outputs, warnings } = await run(fakeSteps(), undefined, parentNodes(...all));
    expect(requests).toEqual([]);
    expect(opened).toEqual([]);
    expect(stepRun).toMatchObject({ path: 'build', status: 'reused', reusedFrom: 'p', order: 2 });
    expect(outputs['summary']).toHaveLength(6);
    expect(warnings).toHaveLength(3);
    expect(events.filter(e => e.type === 'StepReused').map(e => 'path' in e && e.path)).toEqual(['build']);
  });
});
