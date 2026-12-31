/**
 * @mechanic node-presentation
 */
import type { NodeView, Run, TranscriptEntry } from '../../contract/ui-api-contract';
import {
  crackTarget, displayNode, displayRun, formatDuration, formatUsd, pathParts, runName, runProgress, sliceDisplay, slicePathOf, stackDisplay, timelineRows, transcriptLine,
} from './node-presentation';
import type { Display, PauseAction, RunTarget } from './node-presentation';

/** More reused steps than this in a row fold into one row. */
const MAX_REUSED_IN_A_ROW = 3;

/** How far a run is, in words: `5 of 12 steps`, `stopped at step 10 of 12`, `7 ran, 5 reused`. */
export function progressText(run: Run, nodes: readonly NodeView[]): string {
  const { done, total } = runProgress(nodes);
  const reused = nodes.filter(node => node.kind !== 'stack' && node.status === 'reused').length;
  if (crackTarget(nodes) !== undefined) {
    return `stopped at step ${done} of ${total}`;
  }
  return run.status === 'succeeded' && reused > 0 ? `${done - reused} ran, ${reused} reused` : `${done} of ${total} step${total === 1 ? '' : 's'}`;
}

/** The step a failed run stopped at: the one that failed or was cancelled, or, for a run cancelled between steps, the one that was next. */
export interface StopPoint {
  readonly node: NodeView;
  /** Where its log is; absent for a step that never started. */
  readonly target?: RunTarget;
}

export function stopPoint(run: Run, nodes: readonly NodeView[]): StopPoint | undefined {
  if (run.status !== 'failed') {
    return undefined;
  }
  const target = crackTarget(nodes);
  const cracked = nodes.find(node => node.path === target?.node);
  if (cracked !== undefined && target !== undefined) {
    return { node: cracked, target };
  }
  const next = displayRun(run).status === 'cancelled' ? nodes.find(node => node.kind !== 'stack' && node.status === 'skipped') : undefined;
  return next === undefined ? undefined : { node: next };
}

/** The step a run is at: the one running, paused before or stopped at. */
export function currentPath(run: Run, nodes: readonly NodeView[]): string | undefined {
  switch (run.status) {
    case 'running':
      return runProgress(nodes).current?.path;
    case 'paused':
      return run.pausedBefore;
    case 'failed':
      return stopPoint(run, nodes)?.node.path;
    case 'succeeded':
      return undefined;
  }
}

/** The step a rerun of this run starts from unless the user picks another: where it is or stopped, else its first. */
export function rerunFrom(run: Run, nodes: readonly NodeView[]): string {
  const at = run.status === 'running' ? undefined : currentPath(run, nodes);
  return at ?? nodes.find(node => node.status === 'failed')?.path ?? nodes[0]?.path ?? '';
}

/** A step's look in a run's list: as {@link displayNode}, but the one a paused run goes on with is banked, and next. */
export function displayStep(run: Run, node: NodeView): Display {
  const shown = displayNode(node);
  return run.status === 'paused' && node.path === run.pausedBefore ? { ...shown, status: 'paused', tone: 'H', word: 'next' } : shown;
}

export interface StepRow {
  readonly kind: 'step';
  readonly node: NodeView;
  /** Its id: a sub-step's own, without its stack and slice. */
  readonly name: string;
  readonly display: Display;
}

/** Reused steps in a row, folded. */
export interface ReusedRow {
  readonly kind: 'reused';
  readonly key: string;
  readonly steps: readonly StepRow[];
}

export interface SliceRow {
  readonly kind: 'slice';
  readonly path: string;
  readonly key: string;
  readonly display: Display;
  readonly done: number;
  readonly total: number;
  /** The run is at one of its steps, so it starts open. */
  readonly current: boolean;
  readonly steps: readonly (StepRow | ReusedRow)[];
}

export interface StackRow {
  readonly kind: 'stack';
  readonly node: NodeView;
  readonly display: Display;
  readonly slices: number;
}

export type ListRow = StepRow | ReusedRow | SliceRow | StackRow;

/** A run's steps as an unfolding list: top-level steps, a stack's heading, and under it its slices with their steps. */
export function stepList(run: Run, nodes: readonly NodeView[]): readonly ListRow[] {
  const at = currentPath(run, nodes);
  const rowOf = (node: NodeView): StepRow => ({ kind: 'step', node, name: pathParts(node.path).sub ?? node.path, display: displayStep(run, node) });
  const rows: ListRow[] = [];
  for (const row of timelineRows(nodes)) {
    if (row.kind === 'slice') {
      const steps = nodes.filter(node => slicePathOf(node.path) === row.path);
      const { done, total } = runProgress(steps);
      rows.push({
        kind: 'slice', path: row.path, key: row.key, display: sliceDisplay(steps, run.status), done, total,
        current: at !== undefined && slicePathOf(at) === row.path, steps: foldReused(steps.map(rowOf)),
      });
    } else if (!row.inSlice) {
      const node = row.node as NodeView;
      rows.push(node.kind === 'stack'
        ? { kind: 'stack', node, display: stackDisplay(node, nodes), slices: new Set(nodes.flatMap(other => pathParts(other.path).step === node.path ? slicePathOf(other.path) ?? [] : [])).size }
        : rowOf(node));
    }
  }
  return foldReused(rows);
}

function foldReused(rows: readonly StepRow[]): (StepRow | ReusedRow)[];
function foldReused(rows: readonly ListRow[]): ListRow[];
function foldReused(rows: readonly ListRow[]): ListRow[] {
  const folded: ListRow[] = [];
  let streak: StepRow[] = [];
  const close = (): void => {
    const first = streak[0];
    folded.push(...first !== undefined && streak.length > MAX_REUSED_IN_A_ROW ? [{ kind: 'reused' as const, key: first.node.path, steps: streak }] : streak);
    streak = [];
  };
  for (const row of rows) {
    if (row.kind === 'step' && row.display.status === 'reused') {
      streak.push(row);
    } else {
      close();
      folded.push(row);
    }
  }
  close();
  return folded;
}

/** The warnings the steps gave themselves, each with its step, in run order. */
export function runStepWarnings<N extends NodeView>(nodes: readonly N[]): readonly { readonly node: N; readonly message: string }[] {
  return nodes.flatMap(node => (node.warnings ?? []).map(message => ({ node, message })));
}

/** The quiet figures next to a step's status: time, cost and turns, or where a reused one came from. */
export function stepFigures(node: NodeView & { readonly messageCount?: number | undefined }, now: number): readonly string[] {
  if (node.reusedFrom !== undefined) {
    return [`from ${runName(node.reusedFrom).tag ?? node.reusedFrom}`];
  }
  if (node.status === 'running') {
    return [
      ...node.startedAt !== undefined ? [formatDuration(now - Date.parse(node.startedAt))] : [],
      ...node.messageCount !== undefined && node.kind === 'agent' ? [`${node.messageCount} message${node.messageCount === 1 ? '' : 's'}`] : [],
    ];
  }
  return [
    ...node.durationMs !== undefined ? [formatDuration(node.durationMs)] : [],
    ...node.costUsd !== undefined ? [formatUsd(node.costUsd)] : [],
    ...node.turns !== undefined ? [`${node.turns} turn${node.turns === 1 ? '' : 's'}`] : [],
    ...node.exitCode !== undefined ? [`exit code ${node.exitCode}`] : [],
  ];
}

/** The last thing the agent said, from a node's live lines; none before it spoke, or when they don't reach this server. */
export function lastMessage(live: readonly { readonly entry: TranscriptEntry }[]): string | undefined {
  for (const { entry } of [...live].reverse()) {
    const line = entry.type === 'message' ? transcriptLine(entry) : undefined;
    if (line?.kind === 'text' && line.text.trim() !== '') {
      return line.text.trim();
    }
  }
  return undefined;
}

/** The last lines of a log that say something. */
export function logTail(text: string, lines = 5): readonly string[] {
  return text.split(/\r?\n/).filter(line => line.trim() !== '').slice(-lines);
}

/** The last lines of a transcript, each as one text. */
export function transcriptTail(entries: readonly TranscriptEntry[], lines = 2): readonly string[] {
  return entries.map(transcriptLine).flatMap(line => {
    switch (line.kind) {
      case 'text':
        return line.text.trim() === '' ? [] : [line.text.trim()];
      case 'error':
        return [line.text];
      case 'tool':
        return [`${line.tool} ${line.input}`.trim()];
      case 'log':
        return [];
    }
  }).slice(-lines);
}

/** What a run's bottom bar offers on a phone: its main button and the one next to it. The rest is in a sheet. */
export interface RunActions {
  readonly main: 'review' | 'resume' | 'reforge';
  readonly next?: 'pause' | 'pause-now' | 'review';
}

export function runActions(status: Run['status'], pause: PauseAction): RunActions {
  switch (status) {
    case 'running':
      return { main: 'review', ...pause.kind === 'pause' ? { next: 'pause' } : pause.kind === 'target' ? { next: 'pause-now' } : {} };
    case 'paused':
      return { main: 'resume', next: 'review' };
    case 'failed':
      return { main: 'reforge', next: 'review' };
    case 'succeeded':
      return { main: 'review' };
  }
}
