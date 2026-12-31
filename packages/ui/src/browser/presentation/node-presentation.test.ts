import { describe, expect, it } from 'vitest';
import type { Pipeline, Run, StepRun } from '../../contract/ui-api-contract';
import {
  axisTicks, cancelAction, crackTarget, displayNode, displayRun, displaySummary, formatDuration, formatTokens, formatUsd, formatWhen, pauseAction, pauseTargetText, previewActionDisplay, repoContextRows, runName, runProgress, scopingDoc, sliceDisplay, slicesOf, stackDisplay, STALE_AFTER_MS, stepWarningRows,
  tabsFor, timelineRows, transcriptLine,
} from './node-presentation';

const T = '2026-12-25T08:00:00.000Z';

function node(path: string, overrides: Partial<StepRun> = {}): StepRun {
  return { path, kind: 'agent', status: 'succeeded', order: 0, outputs: {}, commits: {}, ...overrides };
}

function run(overrides: Partial<Run> = {}): Run {
  return {
    formatVersion: 2, id: 'r', pipeline: 'demo', pipelineFile: '/p.yaml', inputs: {}, repos: {}, extraContext: [],
    status: 'running', startedAt: T, costUsd: 0, tokens: { input: 0, output: 0 }, warnings: [], ...overrides,
  };
}

describe('node-presentation', () => {
  it('maps each status to its metal: bronze, steel, ember, red, ash', () => {
    expect(displayNode(node('a'))).toMatchObject({ status: 'succeeded', tone: 'S', patched: false });
    expect(displayNode(node('a', { status: 'reused' }))).toMatchObject({ tone: 'U', aside: 'tempered' });
    expect(displayNode(node('a', { status: 'running' }))).toMatchObject({ tone: 'L', aside: 'forging' });
    expect(displayNode(node('a', { status: 'failed', error: 'boom' }))).toMatchObject({ status: 'failed', tone: 'F' });
    expect(displayNode(node('a', { status: 'pending' })).tone).toBe('P');
    expect(displayNode(node('a', { status: 'skipped' })).tone).toBe('K');
  });

  it('derives cancelled from the cancel error, for nodes and runs', () => {
    expect(displayNode(node('a', { status: 'failed', error: 'cancelled' }))).toMatchObject({ status: 'cancelled', tone: 'C' });
    expect(displayRun(run({ status: 'failed', error: 'the run was cancelled' }))).toMatchObject({ status: 'cancelled', tone: 'C' });
    expect(displayRun(run({ status: 'failed', error: 'step x failed' })).status).toBe('failed');
  });

  it('puts the patch hammer on a patched node and on a slice with one', () => {
    const patched = node('build/02-x/implement', { patchedFrom: 'p1', resolvedConflicts: [{ repo: 'backend', files: ['a.ts'] }] });
    expect(displayNode(patched)).toMatchObject({ patched: true, aside: 'patched' });
    expect(sliceDisplay([patched, node('build/02-x/test', { kind: 'command' })])).toMatchObject({ status: 'succeeded', patched: true });
  });

  it('shows a foreign running run as stale after 20 quiet minutes, never an owned one', () => {
    const now = Date.parse(T) + STALE_AFTER_MS + 1000;
    expect(displayRun(run(), { owned: false, lastEventAt: T, now })).toMatchObject({ status: 'stale', tone: 'K' });
    expect(displayRun(run(), { owned: true, lastEventAt: T, now }).status).toBe('running');
    expect(displayRun(run(), { owned: false, lastEventAt: T, now: Date.parse(T) + 60_000 }).status).toBe('running');
    expect(displayRun(run({ status: 'succeeded' }), { owned: false, lastEventAt: T, now }).status).toBe('succeeded');
  });

  it('summarises a slice from its sub-nodes', () => {
    expect(sliceDisplay([node('a', { status: 'succeeded' }), node('b', { status: 'running' })]).status).toBe('running');
    expect(sliceDisplay([node('a', { status: 'succeeded' }), node('b', { status: 'failed' })]).status).toBe('failed');
    expect(sliceDisplay([node('a', { status: 'reused' }), node('b', { status: 'reused' })]).status).toBe('reused');
    expect(sliceDisplay([node('a', { status: 'reused' }), node('b', { status: 'succeeded' })]).status).toBe('succeeded');
    expect(sliceDisplay([node('a', { status: 'pending' })]).status).toBe('pending');
    expect(sliceDisplay([]).status).toBe('pending');
  });

  it('says when a run started: the time today, the day before that', () => {
    const at = new Date(2026, 11, 31, 14, 2);
    expect(formatWhen(at.toISOString(), new Date(2026, 11, 31, 23, 0).getTime())).toMatch(/14:02/);
    expect(formatWhen(at.toISOString(), new Date(2027, 0, 1, 1, 0).getTime())).not.toMatch(/14:02/);
    expect(formatWhen('soon', 0)).toBe('soon');
  });

  it('counts a run\'s progress over the nodes that work, and names the last one running', () => {
    const nodes = [
      node('scope'), node('slice', { status: 'reused' }), node('build', { kind: 'stack', status: 'running' }),
      node('build/01-a/implement', { status: 'failed' }), node('build/02-b/implement', { status: 'running' }),
      node('build/03-c/implement', { status: 'running' }), node('report', { status: 'pending' }), node('notes', { status: 'skipped' }),
    ];
    const progress = runProgress(nodes);
    expect(progress).toMatchObject({ done: 3, total: 7 });
    expect(progress.current?.path).toBe('build/03-c/implement');
    expect(runProgress([])).toEqual({ done: 0, total: 0, current: undefined });
  });

  it('offers Cancel only for running runs this server owns (r23)', () => {
    expect(cancelAction(run(), true)).toEqual({ shown: true, enabled: true });
    expect(cancelAction(run(), false)).toMatchObject({ shown: true, enabled: false, hint: expect.stringContaining('Ctrl-C') as unknown });
    expect(cancelAction(run({ status: 'succeeded' }), true).shown).toBe(false);
    expect(cancelAction(run({ status: 'paused', pausedBefore: 'report' }), false)).toEqual({ shown: true, enabled: true });
    expect(cancelAction(run({ status: 'paused' }), true)).toEqual({ shown: true, enabled: true });
  });

  it('shows a paused run as banked ember, still', () => {
    expect(displayRun(run({ status: 'paused', pausedBefore: 'report' }))).toMatchObject({ status: 'paused', tone: 'H', word: 'paused' });
    expect(displaySummary({ status: 'paused', pausedBefore: 'build/02-ui/implement' })).toMatchObject({ tone: 'H', aside: 'before build/02-ui/implement' });
    expect(displaySummary({ status: 'running', pauseRequested: true })).toMatchObject({ tone: 'L', aside: 'pausing' });
    expect(displaySummary({ status: 'running' })).toMatchObject({ aside: 'forging' });
    expect(displaySummary({ status: 'paused' }, 'patch')).toMatchObject({ patched: true });
    expect(displaySummary({ status: 'running', pauseAfter: 'build:02' })).toMatchObject({ tone: 'L', aside: 'will pause after build:02' });
    expect(displaySummary({ status: 'running', pauseAfter: 'build:02', pauseRequested: true })).toMatchObject({ aside: 'pausing' });
    expect(pauseTargetText('plan')).toBe('Will pause after plan');
  });

  it('offers Pause on a running run, Undo while pausing and Resume on a paused one, owned or not', () => {
    const nodes = [
      { ...node('scope'), label: 'scope' },
      { ...node('build', { kind: 'stack', status: 'running' }), label: 'build' },
      { ...node('build/02-ui/implement', { status: 'running' }), label: 'build:02/implement' },
      { ...node('report', { status: 'pending' }), label: 'report' },
    ];
    expect(pauseAction(run(), false, nodes)).toEqual({ kind: 'pause' });
    expect(pauseAction(run(), true, nodes)).toEqual({ kind: 'pausing', after: 'build:02/implement' });
    expect(pauseAction(run(), true)).toEqual({ kind: 'pausing' });
    expect(pauseAction(run({ status: 'paused', pausedBefore: 'report' }), false, nodes)).toEqual({ kind: 'resume', before: 'report' });
    expect(pauseAction(run({ status: 'paused', pausedBefore: 'gone' }), false, nodes)).toEqual({ kind: 'resume', before: 'gone' });
    expect(pauseAction(run({ status: 'succeeded' }), true, nodes)).toEqual({ kind: 'none' });
    expect(pauseAction(run({ status: 'failed' }), false, nodes)).toEqual({ kind: 'none' });
    expect(pauseAction(run(), false, nodes, 'build:02')).toEqual({ kind: 'target', after: 'build:02' });
    expect(pauseAction(run(), true, nodes, 'build:02')).toEqual({ kind: 'pausing', after: 'build:02/implement' });
    expect(pauseAction(run({ status: 'paused', pausedBefore: 'report' }), false, nodes, 'build:02')).toEqual({ kind: 'resume', before: 'report' });
  });

  it('shows a half-done slice of a paused run as paused, not live', () => {
    const half = [node('a', { status: 'succeeded' }), node('b', { status: 'pending' })];
    expect(sliceDisplay(half).status).toBe('running');
    expect(sliceDisplay(half, 'running').status).toBe('running');
    expect(sliceDisplay(half, 'paused')).toMatchObject({ status: 'paused', tone: 'H' });
    expect(sliceDisplay([node('a'), node('b')], 'paused').status).toBe('succeeded');
    expect(sliceDisplay([node('a', { status: 'pending' })], 'paused').status).toBe('pending');
  });

  it('puts a slice heading before the first sub-node of each slice', () => {
    const nodes = [node('scope'), node('build', { kind: 'stack' }), node('build/01-api/implement'), node('build/01-api/test'), node('build/02-ui/implement'), node('report')];
    const rows = timelineRows(nodes).map(r => r.kind === 'slice' ? `slice ${r.key} (${r.nodes.length})` : r.node.path);
    expect(rows).toEqual(['scope', 'build', 'slice 01-api (2)', 'build/01-api/implement', 'build/01-api/test', 'slice 02-ui (1)', 'build/02-ui/implement', 'report']);
    expect([...slicesOf(nodes, 'build').keys()]).toEqual(['01-api', '02-ui']);
  });

  it('gives each kind its tabs', () => {
    expect(tabsFor({ kind: 'agent' }).map(t => t.id)).toEqual(['out', 'tx', 'ctx', 'commits', 'fp']);
    expect(tabsFor({ kind: 'command' })[0]?.id).toBe('logs');
    expect(tabsFor({ kind: 'stack' }).map(t => t.id)).toEqual(['br', 'sl']);
  });

  it('shows one line per tool call and tool errors apart', () => {
    expect(transcriptLine({ type: 'message', role: 'tool', text: 'Read src/auth/routes.ts' })).toEqual({ kind: 'tool', tool: 'Read', input: 'src/auth/routes.ts' });
    expect(transcriptLine({ type: 'message', role: 'tool', text: 'tool error: exit 1' })).toEqual({ kind: 'error', text: 'tool error: exit 1' });
    expect(transcriptLine({ type: 'message', role: 'assistant', text: 'Done.' })).toEqual({ kind: 'text', text: 'Done.' });
  });

  it('formats durations, cost and tokens', () => {
    expect(formatDuration(42_000)).toBe('42s');
    expect(formatDuration(247_000)).toBe('4m 07s');
    expect(formatDuration(3_780_000)).toBe('1h 03m');
    expect(formatDuration(undefined)).toBe('');
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(340)).toBe('340ms');
    expect(formatDuration(1000)).toBe('1s');
    expect(formatDuration(4_234)).toBe('4.2s');
    expect(formatDuration(9_960)).toBe('10s');
    expect(formatUsd(1.5)).toBe('$1.50');
    expect(formatTokens({ input: 262_000, output: 1_200_000 })).toBe('262k in · 1.2M out');
  });

  it('gives the timeline axis distinct round ticks, also for a sub-second run', () => {
    const short = axisTicks(1_080);
    expect(short.map(tick => tick.label)).toEqual(['0s', '250ms', '500ms', '750ms', '1s']);
    expect(new Set(short.map(tick => tick.label)).size).toBe(short.length);
    expect(short.every(tick => tick.at >= 0 && tick.at <= 1)).toBe(true);
    expect(axisTicks(4_000_000).map(tick => tick.label)).toEqual(['0s', '15m', '30m', '45m', '1h']);
    expect(axisTicks(0)).toEqual([{ label: '0s', at: 0 }]);
  });

  it('shows a preview action in the metal of what it will become: reuse steel, patch with the hammer, skip dashed', () => {
    expect(previewActionDisplay('reuse')).toMatchObject({ tone: 'U', patched: false });
    expect(previewActionDisplay('patch')).toMatchObject({ tone: 'P', patched: true });
    expect(previewActionDisplay('run').tone).toBe('P');
    expect(previewActionDisplay('fresh').word).toBe('built fresh');
    expect(previewActionDisplay('skip').tone).toBe('K');
  });

  it('lists the repo context of the node\'s recorded repos, in declared input order, minus a file the step declares', () => {
    const pipeline = {
      inputs: {
        scope: { name: 'scope', type: 'file', required: true },
        b: { name: 'b', type: 'git', base: 'main', required: true, context: ['context/repos/b/AGENTS.md', 'context/shared.md'] },
        a: { name: 'a', type: 'git', base: 'main', required: true, context: ['context/shared.md', 'context/repos/a/AGENTS.md'] },
      },
    } as unknown as Pipeline;
    expect(repoContextRows(pipeline, ['a', 'b'], [])).toEqual([
      { label: 'Context for repo b: AGENTS.md', file: 'context/repos/b/AGENTS.md' },
      { label: 'Context for repo b: shared.md', file: 'context/shared.md' },
      { label: 'Context for repo a: AGENTS.md', file: 'context/repos/a/AGENTS.md' },
    ]);
    expect(repoContextRows(pipeline, ['a'], ['context/repos/a/AGENTS.md'])).toEqual([{ label: 'Context for repo a: shared.md', file: 'context/shared.md' }]);
    expect(repoContextRows(pipeline, [], [])).toEqual([]);
    // An older run records no repos: the browser doesn't guess them.
    expect(repoContextRows(pipeline, undefined, [])).toEqual([]);
  });

  it('counts step warnings on a node, a slice, a stack, a run and a summary; none when there are none', () => {
    const plan = node('build/01-api/plan', { warnings: ['two open questions'] });
    const impl = node('build/01-api/implement', { warnings: ['tests skipped', 'no lint config'] });
    const other = node('build/02-web/implement');
    const stack = node('build', { kind: 'stack' });
    expect(displayNode(impl).warned).toBe(2);
    expect(displayNode(other).warned).toBe(0);
    expect(displayNode(node('a', { status: 'failed', error: 'cancelled', warnings: ['w'] }))).toMatchObject({ status: 'cancelled', warned: 1 });
    expect(sliceDisplay([plan, impl]).warned).toBe(3);
    expect(sliceDisplay([plan, node('build/01-api/x', { status: 'running' })], 'paused')).toMatchObject({ status: 'paused', warned: 1 });
    expect(displayNode(stack).warned).toBe(0);
    expect(stackDisplay(stack, [node('scope', { warnings: ['x'] }), stack, plan, impl, other])).toMatchObject({ status: 'succeeded', warned: 3 });
    expect(displayRun(run({ stepWarnings: [{ path: 'scope', message: 'x' }] })).warned).toBe(1);
    expect(displayRun(run()).warned).toBe(0);
    expect(displaySummary({ status: 'succeeded', stepWarnings: 4 }).warned).toBe(4);
    expect(displaySummary({ status: 'paused', pausedBefore: 'b', stepWarnings: 2 })).toMatchObject({ aside: 'before b', warned: 2 });
    expect(displaySummary({ status: 'succeeded' }).warned).toBe(0);
    expect(previewActionDisplay('reuse').warned).toBe(0);
  });

  it('lists a node\'s step warnings in the order the step gave them', () => {
    expect(stepWarningRows(node('a', { warnings: ['first', 'second'] }))).toEqual(['first', 'second']);
    expect(stepWarningRows(node('a'))).toEqual([]);
  });

  it('lands a failed run on the first node that cracked, not on its stack', () => {
    const nodes = [
      node('scope'),
      node('build', { kind: 'stack', status: 'failed' }),
      node('build/02-b/verify', { kind: 'command', status: 'failed' }),
    ];
    expect(crackTarget(nodes)).toEqual({ node: 'build/02-b/verify', tab: 'logs' });
    expect(crackTarget([node('scope', { status: 'failed' })])).toEqual({ node: 'scope', tab: 'tx' });
    expect(crackTarget([node('scope')])).toBeUndefined();
  });
});

describe('runName', () => {
  it('names a run after its slug, with the hex suffix as its tag', () => {
    expect(runName('checkout-v2-20261230-1412-a3f')).toEqual({ name: 'checkout-v2', tag: 'a3f', full: 'checkout-v2-20261230-1412-a3f' });
    expect(runName('release-2026-20261230-1412-0b1')).toEqual({ name: 'release-2026', tag: '0b1', full: 'release-2026-20261230-1412-0b1' });
  });

  it('reads an old id as itself', () => {
    expect(runName('20261223-1412-a3f')).toEqual({ name: '20261223-1412-a3f', tag: 'a3f', full: '20261223-1412-a3f' });
  });

  it('reads junk as itself, without a tag', () => {
    for (const junk of ['x', '', 'a-b-c', 'checkout-2026123-1412-a3f', 'checkout-20261230-1412-xyz']) {
      expect(runName(junk)).toEqual({ name: junk, full: junk });
    }
  });
});

describe('scopingDoc', () => {
  const file = (source: string, path = '/runs/x/inputs/doc.md') => ({ type: 'file' as const, source, path });

  it('names a plain path by its base name, extension kept, with the full path to hover', () => {
    expect(scopingDoc({ inputs: { brief: { type: 'text', value: 'hi' }, scope: file('/home/me/docs/Scope (v2) FINAL.md') } }))
      .toEqual({ name: 'Scope (v2) FINAL.md', path: '/home/me/docs/Scope (v2) FINAL.md' });
  });

  it('names a rerun after its original source, never its copy under inputs/', () => {
    const rerun = { inputs: { scope: { ...file('/home/me/scope.md', '/runs/p/inputs/scope.md'), origin: '/home/me/Checkout v2.md' } } };
    expect(scopingDoc(rerun)).toEqual({ name: 'Checkout v2.md', path: '/home/me/Checkout v2.md' });
    expect(scopingDoc({ inputs: { scope: file('/home/me/scope.md', '/runs/p/inputs/scope.md') } })?.name).toBe('scope.md');
  });

  it('reads an upload by the name it was uploaded as', () => {
    expect(scopingDoc({ inputs: { scope: file('upload:Plan.md') } })).toEqual({ name: 'Plan.md', path: 'upload:Plan.md' });
  });

  it('shows nothing without a file input', () => {
    expect(scopingDoc({ inputs: { brief: { type: 'text', value: 'hi' } } })).toBeUndefined();
    expect(scopingDoc({ inputs: {} })).toBeUndefined();
  });

  it('prefers the first required file input of the declarations', () => {
    const run = { inputs: { notes: file('/a/notes.md'), scope: file('/a/scope.md') } };
    expect(scopingDoc(run, [{ name: 'notes', type: 'file', required: false }, { name: 'scope', type: 'file', required: true }])?.name).toBe('scope.md');
    expect(scopingDoc(run, [{ name: 'notes', type: 'file', required: false }, { name: 'scope', type: 'file', required: false }])?.name).toBe('notes.md');
    expect(scopingDoc(run, [{ name: 'brief', type: 'text', required: true }])).toBeUndefined();
  });
});
