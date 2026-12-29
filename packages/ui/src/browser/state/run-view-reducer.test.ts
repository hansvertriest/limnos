import { describe, expect, it } from 'vitest';
import type { EngineEvent, NodeView, Run, RunView } from '../../contract/ui-api-contract';
import { RunViewReducer, defaultNode, runCost } from './run-view-reducer';
import type { RunViewState } from './run-view-state';

const T = '2026-12-25T08:00:00.000Z';

function run(overrides: Partial<Run> = {}): Run {
  return {
    formatVersion: 2, id: '20261225-0800-abc', pipeline: 'demo', pipelineFile: '/p/demo.yaml', inputs: {}, repos: {},
    extraContext: [], status: 'running', startedAt: T, costUsd: 0, tokens: { input: 0, output: 0 }, warnings: [],
    ...overrides,
  };
}

function node(path: string, order: number, overrides: Partial<NodeView> = {}): NodeView {
  return { path, label: path, kind: 'agent', status: 'pending', order, outputs: {}, commits: {}, ...overrides };
}

function view(nodes: NodeView[], overrides: Partial<RunView> = {}): RunView {
  return { run: run(), nodes, refs: null, owned: true, pauseRequested: false, ...overrides };
}

let seq = 0;
function ev(body: Record<string, unknown>): { type: 'event'; event: EngineEvent } {
  seq += 1;
  return { type: 'event', event: { runId: '20261225-0800-abc', seq, time: `2026-12-25T08:00:${String(seq).padStart(2, '0')}.000Z`, ...body } as EngineEvent };
}

const reducer = new RunViewReducer();

function fold(state: RunViewState, ...actions: Parameters<RunViewReducer['reduce']>[1][]): RunViewState {
  return actions.reduce((s, a) => reducer.reduce(s, a), state);
}

describe('run-view-store reducer', () => {
  it('opens on the running node and follows the next one until the user picks another', () => {
    seq = 10;
    const start = reducer.initial(view([
      node('scope', 0, { status: 'succeeded' }),
      node('slice', 1, { status: 'running' }),
      node('report', 2),
    ]), 10);
    expect(start.selected).toBe('slice');
    expect(start.follow).toBe(true);

    const moved = fold(start,
      ev({ type: 'StepFinished', path: 'slice', durationMs: 5000, outputs: { summary: '/o/summary.md' }, costUsd: 0.5, turns: 4 }),
      ev({ type: 'StepStarted', path: 'report', kind: 'agent' }));
    expect(moved.selected).toBe('report');
    expect(moved.nodes.find(n => n.path === 'slice')).toMatchObject({ status: 'succeeded', costUsd: 0.5, turns: 4, durationMs: 5000 });
    expect(moved.run.costUsd).toBe(0.5);

    const picked = reducer.reduce(moved, { type: 'select', path: 'scope', tab: 'tx' });
    expect(picked).toMatchObject({ selected: 'scope', tab: 'tx', follow: false });
    const after = fold(picked, ev({ type: 'StepFinished', path: 'report', durationMs: 1, outputs: {} }), ev({ type: 'StepStarted', path: 'other', kind: 'command' }));
    expect(after.selected).toBe('scope');
  });

  it('keeps a selection from the URL and does not follow then', () => {
    const state = reducer.initial(view([node('a', 0, { status: 'succeeded' }), node('b', 1, { status: 'running' })]), 0, { node: 'a', tab: 'ctx' });
    expect(state).toMatchObject({ selected: 'a', tab: 'ctx', follow: false });
  });

  it('ignores events at or below the last applied sequence number', () => {
    const state = reducer.initial(view([node('a', 0, { status: 'running' })]), 20);
    const old = reducer.reduce(state, { type: 'event', event: { runId: 'r', seq: 20, time: T, type: 'StepFailed', path: 'a', error: 'x', durationMs: 1 } });
    expect(old).toBe(state);
    const fresh = reducer.reduce(state, { type: 'event', event: { runId: 'r', seq: 21, time: T, type: 'StepFailed', path: 'a', error: 'x', durationMs: 1 } });
    expect(fresh.nodes[0]?.status).toBe('failed');
    expect(fresh.lastSeq).toBe(21);
  });

  it('counts live messages and keeps transcript and log lines per node', () => {
    seq = 0;
    const state = fold(reducer.initial(view([node('a', 0)]), 0),
      ev({ type: 'StepStarted', path: 'a', kind: 'agent' }),
      ev({ type: 'Message', path: 'a', role: 'assistant', text: 'Reading.' }),
      ev({ type: 'Message', path: 'a', role: 'tool', text: 'Read src/x.ts' }),
      ev({ type: 'Log', path: 'a', stream: 'stdout', text: 'ok\n' }));
    expect(state.nodes[0]?.messageCount).toBe(2);
    expect(state.live['a']?.map(e => e.entry.type)).toEqual(['message', 'message', 'log']);
    expect(state.nodes[0]?.lastEventAt).toBe('2026-12-25T08:00:04.000Z');
  });

  it('has no message count for a node that was already running when the view opened (E2)', () => {
    seq = 0;
    const state = fold(reducer.initial(view([node('a', 0, { status: 'running' }), node('b', 1)]), 0),
      ev({ type: 'Message', path: 'a', role: 'assistant', text: 'Late.' }),
      ev({ type: 'StepFinished', path: 'a', durationMs: 1, outputs: {} }),
      ev({ type: 'StepStarted', path: 'b', kind: 'agent' }),
      ev({ type: 'Message', path: 'b', role: 'assistant', text: 'From the start.' }));
    expect(state.nodes.map(n => n.messageCount)).toEqual([undefined, 1]);
  });

  it('counts a step\'s cost once when an event the snapshot already holds arrives again (P5)', () => {
    seq = 30;
    // The snapshot was read after `a` finished, but says it covers only up to seq 30, so the
    // StepFinished of `a` (seq 31) arrives as an event as well.
    const snapshot = view([
      node('a', 0, { status: 'succeeded', costUsd: 0.4 }),
      node('old', 1, { status: 'reused', costUsd: 9 }),
      node('b', 2, { status: 'pending' }),
    ], { run: run({ costUsd: 0.4 }) });
    const state = fold(reducer.initial(snapshot, 30),
      ev({ type: 'StepFinished', path: 'a', durationMs: 1, outputs: {}, costUsd: 0.4 }),
      ev({ type: 'StepStarted', path: 'b', kind: 'agent' }),
      ev({ type: 'StepFinished', path: 'b', durationMs: 1, outputs: {}, costUsd: 0.1 }));
    expect(state.run.costUsd).toBeCloseTo(0.5);
    const again = reducer.reduce(state, { type: 'event', event: { runId: 'r', seq: 31, time: T, type: 'StepFinished', path: 'a', durationMs: 1, outputs: {}, costUsd: 0.4 } });
    expect(again).toBe(state);
  });

  it('leaves stacks and reused nodes out of the run cost', () => {
    expect(runCost([
      { ...node('build', 1, { kind: 'stack', status: 'succeeded', costUsd: 0.3 }) },
      { ...node('build/01-a/implement', 1.5, { status: 'succeeded', costUsd: 0.3 }) },
      { ...node('scope', 0, { status: 'reused', costUsd: 2 }) },
    ])).toBeCloseTo(0.3);
  });

  it('adds a sub-node the snapshot lacks after its stack, then fills in its label and order', () => {
    seq = 0;
    const state = fold(reducer.initial(view([node('build', 1, { kind: 'stack', status: 'running' }), node('report', 2)]), 0),
      ev({ type: 'StepStarted', path: 'build/01-api/implement', kind: 'agent' }));
    expect(state.nodes.map(n => n.path)).toEqual(['build', 'build/01-api/implement', 'report']);
    expect(state.needsRefresh).toBe(true);
    expect(state.selected).toBe('build/01-api/implement');

    const filled = reducer.reduce(state, {
      type: 'fill',
      view: view([node('build', 1, { kind: 'stack' }), node('build/01-api/implement', 1.33, { label: 'build:01/implement' }), node('build/01-api/test', 1.66), node('report', 2)]),
    });
    expect(filled.nodes.map(n => n.path)).toEqual(['build', 'build/01-api/implement', 'build/01-api/test', 'report']);
    expect(filled.nodes[1]).toMatchObject({ label: 'build:01/implement', status: 'running' });
    expect(filled.needsRefresh).toBe(false);
  });

  it('marks a patched node, a reused node, and moves branch refs on commits', () => {
    seq = 0;
    const refs = { backend: { branch: 'limnos/r/run', sha: 'a1', slices: { '01-api': { branch: 'limnos/r/01-api', sha: 'b1' } } } };
    const state = fold(reducer.initial(view([node('scope', 0), node('build/01-api/implement', 1)], { run: run({ parent: 'p1', mode: 'patch' }), refs }), 0),
      ev({ type: 'StepReused', path: 'scope', from: 'p1' }),
      ev({ type: 'StepStarted', path: 'build/01-api/implement', kind: 'agent', patch: true }),
      ev({ type: 'Committed', path: 'build/01-api/implement', repo: 'backend', branch: 'limnos/r/01-api', sha: 'c2', message: 'm' }),
      ev({ type: 'BranchCreated', repo: 'backend', branch: 'limnos/r/02-ui', sha: 'c2', path: 'build/02-ui' }));
    expect(state.nodes[0]).toMatchObject({ status: 'reused', reusedFrom: 'p1' });
    expect(state.nodes[1]).toMatchObject({ status: 'running', patchedFrom: 'p1', commits: { backend: 'c2' } });
    expect(state.refs?.['backend']?.slices).toEqual({ '01-api': { branch: 'limnos/r/01-api', sha: 'c2' }, '02-ui': { branch: 'limnos/r/02-ui', sha: 'c2' } });
  });

  it('ends the run on RunFailed and keeps event warnings with their node across a snapshot', () => {
    seq = 0;
    const start = reducer.initial(view([node('a', 0, { status: 'running' })]), 0);
    const failed = fold(start,
      ev({ type: 'Warning', message: 'scope changed', path: 'a', changed: ['inputs'] }),
      ev({ type: 'RunFailed', error: 'the run was cancelled', durationMs: 9000 }));
    expect(failed.run).toMatchObject({ status: 'failed', error: 'the run was cancelled', durationMs: 9000 });
    const snap = reducer.reduce(failed, { type: 'snapshot', seq: 0, view: view([node('a', 0, { status: 'failed', error: 'cancelled' })], { run: run({ status: 'failed', warnings: ['scope changed'] }) }) });
    expect(snap.warnings).toEqual([{ message: 'scope changed', path: 'a', changed: ['inputs'] }]);
    expect(snap.lastSeq).toBe(2);
    expect(snap.nodes[0]?.status).toBe('failed');
  });

  it('toggles a pause request, pauses before the next node, resumes in place, and drops a request when the run ends', () => {
    seq = 50;
    const start = reducer.initial(view([node('a', 0, { status: 'running' }), node('b', 1)]), 50);
    expect(start.pauseRequested).toBe(false);
    const asked = fold(start, ev({ type: 'PauseRequested' }));
    expect(asked.pauseRequested).toBe(true);
    expect(fold(asked, ev({ type: 'PauseCancelled' })).pauseRequested).toBe(false);

    const paused = fold(asked,
      ev({ type: 'StepFinished', path: 'a', durationMs: 10, outputs: {} }),
      ev({ type: 'RunPaused', before: 'b', durationMs: 4200 }));
    expect(paused.pauseRequested).toBe(false);
    expect(paused.run).toMatchObject({ status: 'paused', pausedBefore: 'b', pausedAt: '2026-12-25T08:00:54.000Z', durationMs: 4200 });

    const resumed = fold(paused, ev({ type: 'RunResumed', before: 'b' }));
    expect(resumed.run.status).toBe('running');
    expect(resumed.run.pausedBefore).toBeUndefined();
    expect(resumed.run.pausedAt).toBeUndefined();

    expect(fold(resumed, ev({ type: 'PauseRequested' }), ev({ type: 'RunFinished', durationMs: 1, costUsd: 0 })).pauseRequested).toBe(false);
    expect(fold(resumed, ev({ type: 'PauseRequested' }), ev({ type: 'RunFailed', error: 'x', durationMs: 1 })).pauseRequested).toBe(false);
    expect(reducer.initial(view([], { pauseRequested: true }), 1).pauseRequested).toBe(true);
  });

  it('holds a target chosen at launch: from the snapshot, replaced by Pause now, withdrawn by Undo, dropped on pause', () => {
    seq = 70;
    const start = reducer.initial(view([node('a', 0, { status: 'running' }), node('b', 1)], { pauseAfter: 'a' }), 70);
    expect(start).toMatchObject({ pauseRequested: false, pauseAfter: 'a' });
    expect(reducer.initial(view([]), 1).pauseAfter).toBeNull();
    const now = fold(start, ev({ type: 'PauseRequested' }));
    expect(now).toMatchObject({ pauseRequested: true, pauseAfter: null });
    const target = fold(reducer.initial(view([node('a', 0, { status: 'running' })]), 70), ev({ type: 'PauseRequested', after: 'b' }));
    expect(target).toMatchObject({ pauseRequested: false, pauseAfter: 'b' });
    expect(fold(target, ev({ type: 'PauseCancelled' }))).toMatchObject({ pauseRequested: false, pauseAfter: null });
    expect(fold(start, ev({ type: 'StepFinished', path: 'a', durationMs: 1, outputs: {} }), ev({ type: 'RunPaused', before: 'b', durationMs: 5 })).pauseAfter).toBeNull();
  });

  it('takes PauseRequested {after} as a target, not a Pause now; the one request file means it replaces a plain request', () => {
    seq = 80;
    const running = reducer.initial(view([node('a', 0, { status: 'running' }), node('b', 1), node('c', 2)]), 80);
    const target = fold(running, ev({ type: 'PauseRequested', after: 'b' }));
    expect(target).toMatchObject({ pauseRequested: false, pauseAfter: 'b' });
    expect(fold(target, ev({ type: 'PauseRequested', after: 'c' }))).toMatchObject({ pauseRequested: false, pauseAfter: 'c' });
    const plain = fold(running, ev({ type: 'PauseRequested' }));
    expect(plain).toMatchObject({ pauseRequested: true, pauseAfter: null });
    expect(fold(plain, ev({ type: 'PauseRequested', after: 'b' }))).toMatchObject({ pauseRequested: false, pauseAfter: 'b' });
  });

  it('opens a finished run on its failed node, else the last one that succeeded', () => {
    expect(defaultNode([node('a', 0, { status: 'succeeded' }), node('b', 1, { status: 'failed' }), node('c', 2, { status: 'skipped' })])).toBe('b');
    expect(defaultNode([node('a', 0, { status: 'succeeded' }), node('b', 1, { status: 'succeeded' }), node('c', 2)])).toBe('b');
    expect(defaultNode([])).toBeNull();
  });

  it('falls back to the default node when the selected one is gone, but keeps a slice path', () => {
    const state = reducer.initial(view([node('build', 0, { kind: 'stack' }), node('build/01-api/implement', 0.5, { status: 'succeeded' })]), 0, { node: 'build/01-api' });
    expect(state.selected).toBe('build/01-api');
    const gone = reducer.initial(view([node('a', 0, { status: 'succeeded' })]), 0, { node: 'nope' });
    expect(gone.selected).toBe('a');
  });

  it('adds a step warning to its node and the run\'s stepWarnings once per sequence number, apart from engine warnings', () => {
    seq = 0;
    const start = reducer.initial(view([node('a', 0, { status: 'running' }), node('b', 1)]), 0);
    const warning = ev({ type: 'Warning', message: 'two open questions', path: 'a', source: 'step' });
    const warned = fold(start, warning, warning, ev({ type: 'Warning', message: 'scope changed', path: 'b', changed: ['inputs'] }));
    expect(warned.nodes.find(n => n.path === 'a')?.warnings).toEqual(['two open questions']);
    expect(warned.nodes.find(n => n.path === 'b')?.warnings).toBeUndefined();
    expect(warned.run.stepWarnings).toEqual([{ path: 'a', message: 'two open questions' }]);
    expect(warned.warnings).toEqual([{ message: 'scope changed', path: 'b', changed: ['inputs'] }]);
    const again = fold(warned, ev({ type: 'Warning', message: 'no tests', path: 'a', source: 'step' }));
    expect(again.nodes[0]?.warnings).toEqual(['two open questions', 'no tests']);
    expect(again.run.stepWarnings).toHaveLength(2);
  });

  it('takes a snapshot\'s step warnings as they are and ignores the events it already holds', () => {
    seq = 0;
    const snapshot = view([node('a', 0, { status: 'succeeded', warnings: ['w1'] })], { run: run({ stepWarnings: [{ path: 'a', message: 'w1' }] }) });
    const start = reducer.initial(snapshot, 3);
    const held = fold(start, ev({ type: 'Warning', message: 'w1', path: 'a', source: 'step' }));
    expect(held.nodes[0]?.warnings).toEqual(['w1']);
    expect(held.run.stepWarnings).toHaveLength(1);
  });

  it('skips a step warning the snapshot already holds when its event comes after the snapshot', () => {
    seq = 0;
    const snapshot = view([node('a', 0, { status: 'running', warnings: ['w1'] })], { run: run({ stepWarnings: [{ path: 'a', message: 'w1' }] }) });
    // Written before the snapshot was read, published after its covered sequence number.
    const late = fold(reducer.initial(snapshot, 0), ev({ type: 'Warning', message: 'w1', path: 'a', source: 'step' }));
    expect(late.nodes[0]?.warnings).toEqual(['w1']);
    expect(late.run.stepWarnings).toEqual([{ path: 'a', message: 'w1' }]);
    const other = fold(late, ev({ type: 'Warning', message: 'w1', path: 'b', source: 'step' }));
    expect(other.run.stepWarnings).toEqual([{ path: 'a', message: 'w1' }, { path: 'b', message: 'w1' }]);
  });
});
