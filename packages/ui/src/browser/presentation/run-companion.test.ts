import { describe, expect, it } from 'vitest';
import type { NodeView, Run, TranscriptEntry } from '../../contract/ui-api-contract';
import {
  currentPath, displayStep, lastMessage, logTail, progressText, rerunFrom, runActions, runStepWarnings, stepFigures, stepList, stopPoint, transcriptTail,
} from './run-companion';

const T = '2026-12-25T08:00:00.000Z';

function node(path: string, status: NodeView['status'] = 'succeeded', overrides: Partial<NodeView> = {}): NodeView {
  return { path, label: path, kind: 'command', status, order: 0, outputs: {}, commits: {}, ...overrides };
}

function run(status: Run['status'], overrides: Partial<Run> = {}): Run {
  return {
    formatVersion: 4, id: 'r', pipeline: 'demo', pipelineFile: '/p.yaml', inputs: {}, repos: {}, extraContext: [],
    status, startedAt: T, costUsd: 0, tokens: { input: 0, output: 0 }, warnings: [], ...overrides,
  };
}

const cancelled = { error: 'the run was cancelled' };
/** scope, then a stack of two slices of two steps, then report. */
function tree(...statuses: NodeView['status'][]): NodeView[] {
  const [scope, a1, a2, b1, b2, report] = statuses;
  return [
    node('scope', scope), node('build', 'running', { kind: 'stack' }),
    node('build/01-a/implement', a1), node('build/01-a/verify', a2), node('build/02-b/implement', b1), node('build/02-b/verify', b2),
    node('report', report),
  ];
}

describe('run companion', () => {
  it('says how far a run is, where it stopped, or what it reused', () => {
    expect(progressText(run('running'), tree('succeeded', 'succeeded', 'running', 'pending', 'pending', 'pending'))).toBe('2 of 6 steps');
    expect(progressText(run('failed'), tree('succeeded', 'succeeded', 'failed', 'skipped', 'skipped', 'skipped'))).toBe('stopped at step 3 of 6');
    expect(progressText(run('succeeded'), tree('reused', 'reused', 'reused', 'succeeded', 'succeeded', 'succeeded'))).toBe('3 ran, 3 reused');
    expect(progressText(run('succeeded'), [node('scope')])).toBe('1 of 1 step');
  });

  it('finds where a failed run stopped, on the step\'s log', () => {
    const nodes = tree('succeeded', 'succeeded', 'failed', 'skipped', 'skipped', 'skipped');
    expect(stopPoint(run('failed'), nodes)).toMatchObject({ node: { path: 'build/01-a/verify' }, target: { tab: 'logs' } });
    expect(rerunFrom(run('failed'), nodes)).toBe('build/01-a/verify');
    expect(stopPoint(run('failed', { error: 'the workspace is gone' }), tree('succeeded', 'skipped'))).toBeUndefined();
    expect(stopPoint(run('running'), nodes)).toBeUndefined();
  });

  it('takes the next step of a run cancelled between two steps', () => {
    const nodes = tree('succeeded', 'succeeded', 'skipped', 'skipped', 'skipped', 'skipped');
    expect(stopPoint(run('failed', cancelled), nodes)).toEqual({ node: nodes[3] });
    expect(rerunFrom(run('failed', cancelled), nodes)).toBe('build/01-a/verify');
  });

  it('reruns from where a run paused, from a failed stack, else from the start', () => {
    expect(rerunFrom(run('paused', { pausedBefore: 'report' }), tree())).toBe('report');
    expect(rerunFrom(run('failed'), [node('slice'), node('build', 'failed', { kind: 'stack' })])).toBe('build');
    expect(rerunFrom(run('running'), tree('succeeded', 'running'))).toBe('scope');
    expect(rerunFrom(run('running'), [])).toBe('');
  });

  it('starts only the slice open that the run is at', () => {
    const open = (of: Run, nodes: NodeView[]) => stepList(of, nodes).flatMap(row => row.kind === 'slice' && row.current ? row.key : []);
    expect(open(run('running'), tree('succeeded', 'succeeded', 'succeeded', 'running', 'pending', 'pending'))).toEqual(['02-b']);
    expect(open(run('paused', { pausedBefore: 'build/01-a/verify' }), tree('succeeded', 'succeeded', 'pending', 'pending', 'pending', 'pending'))).toEqual(['01-a']);
    expect(open(run('failed'), tree('succeeded', 'failed', 'skipped', 'skipped', 'skipped', 'skipped'))).toEqual(['01-a']);
    expect(open(run('succeeded'), tree())).toEqual([]);
  });

  it('lists the steps with the slices under their stack', () => {
    const rows = stepList(run('running'), tree('succeeded', 'succeeded', 'running', 'pending', 'pending', 'pending'));
    expect(rows.map(row => row.kind)).toEqual(['step', 'stack', 'slice', 'slice', 'step']);
    expect(rows[1]).toMatchObject({ slices: 2 });
    expect(rows[2]).toMatchObject({ done: 1, total: 2, display: { status: 'running' }, steps: [{ name: 'implement' }, { name: 'verify' }] });
  });

  it('folds more than 3 reused steps in a row, at the top and in a slice', () => {
    const reused = (...paths: string[]) => paths.map(path => node(path, 'reused'));
    expect(stepList(run('succeeded'), reused('a', 'b', 'c')).map(row => row.kind)).toEqual(['step', 'step', 'step']);
    expect(stepList(run('succeeded'), [...reused('a', 'b', 'c', 'd'), node('e')])).toMatchObject([{ kind: 'reused', key: 'a', steps: [{}, {}, {}, {}] }, { kind: 'step', name: 'e' }]);
    expect(stepList(run('succeeded'), reused('s/01-a/a', 's/01-a/b', 's/01-a/c', 's/01-a/d'))).toMatchObject([{ kind: 'slice', steps: [{ kind: 'reused' }] }]);
  });

  it('shows the step a paused run goes on with as next', () => {
    const paused = run('paused', { pausedBefore: 'report' });
    expect(displayStep(paused, node('report', 'pending'))).toMatchObject({ tone: 'H', word: 'next' });
    expect(displayStep(paused, node('scope', 'pending'))).toMatchObject({ tone: 'P', word: 'pending' });
    expect(currentPath(paused, [])).toBe('report');
  });

  it('gives a step its figures', () => {
    const now = Date.parse(T) + 61_000;
    expect(stepFigures(node('a', 'running', { kind: 'agent', startedAt: T }), now)).toEqual(['1m 01s']);
    expect(stepFigures({ ...node('a', 'running', { kind: 'agent', startedAt: T }), messageCount: 3 }, now)).toEqual(['1m 01s', '3 messages']);
    expect(stepFigures(node('a', 'failed', { durationMs: 4000, exitCode: 1 }), now)).toEqual(['4s', 'exit code 1']);
    expect(stepFigures(node('a', 'reused', { durationMs: 4000, reusedFrom: 'auth-20261225-0800-cc8' }), now)).toEqual(['from cc8']);
    expect(stepFigures(node('a', 'pending'), now)).toEqual([]);
  });

  it('collects the steps\' own warnings', () => {
    expect(runStepWarnings([node('a'), node('b', 'succeeded', { warnings: ['x', 'y'] })]).map(w => `${w.node.path} ${w.message}`)).toEqual(['b x', 'b y']);
  });

  it('picks the last message and the ends of a log and a transcript', () => {
    const message = (role: 'assistant' | 'tool', text: string): TranscriptEntry => ({ type: 'message', role, text });
    const entries = [message('assistant', 'First.'), message('assistant', 'Then this. '), message('tool', 'Read a.ts'), message('tool', 'tool error: gone')];
    expect(lastMessage(entries.map(entry => ({ entry })))).toBe('Then this.');
    expect(lastMessage([])).toBeUndefined();
    expect(transcriptTail(entries)).toEqual(['Read a.ts', 'tool error: gone']);
    expect(logTail('1\n2\n\n3\r\n4\n5\n  \n6\n')).toEqual(['2', '3', '4', '5', '6']);
    expect(logTail('')).toEqual([]);
  });

  it('offers per status one main action and at most one next to it', () => {
    expect(runActions('running', { kind: 'pause' })).toEqual({ main: 'review', next: 'pause' });
    expect(runActions('running', { kind: 'target', after: 'build:02' })).toEqual({ main: 'review', next: 'pause-now' });
    expect(runActions('running', { kind: 'pausing' })).toEqual({ main: 'review' });
    expect(runActions('paused', { kind: 'resume' })).toEqual({ main: 'resume', next: 'review' });
    expect(runActions('failed', { kind: 'none' })).toEqual({ main: 'reforge', next: 'review' });
    expect(runActions('succeeded', { kind: 'none' })).toEqual({ main: 'review' });
  });
});
