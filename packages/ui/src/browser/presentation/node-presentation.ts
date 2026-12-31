/**
 * @mechanic node-presentation
 * @responsibility Decide how a run or node is shown: its display status, metal, marks, labels and progress.
 * @hides Pure functions. Hides the mapping from stored state to what the user sees: cancelled derived from a failed status with the cancel error, reused shown as tempered (steel), succeeded as bronze, running as ember, a paused run as banked ember (still), skipped and pending as ash, the patch hammer, a running run not owned by this server with no event for 20 minutes shown as stale, durations, cost, the node label (the `step[:slice]` user form arrives with the run view, since the browser can't use step-path-codec), and how a run id reads: split for display only by the run entity's rule (the last three dash-separated parts are the stamp), the slug as the run's name and the hex suffix as its quiet tag; an old id, or any string it can't split, reads as itself. It never validates an id: that is the engine's.
 * @interface displayNode(node) / displayRun(run, liveness) / displaySummary(summary, mode?) → { status, tone, word, patched, warned } (`warned`: the step-warning count); runName(id) → { name (the slug, or the whole id when it has none), tag (the 3-hex suffix, or none), full (the id) }; scopingDoc(run, declared inputs?) → { name (the file name the user gave, extension kept), path (its full original path) } | none (the first required file input, else the first file input, else the first file value of the run); sliceDisplay(sub-nodes, runStatus?) and stackDisplay(stack, nodes) (their sub-nodes' warnings summed); stepWarningRows(node); timelineRows(nodes); runProgress(nodes) → { done, total, current } (the nodes that aren't a stack: how many succeeded, were reused or failed, how many there are, and the last one running, or none); repoContextRows(pipeline, repos, declaredFiles); transcriptLine(entry); previewActionDisplay(action); cancelAction(run, owned) (Cancel on a running run this server owns, and on any paused run); pauseAction(run, pauseRequested, nodes, pauseAfter) (a pending target is `target`, worded by pauseTargetText as r28 says); crackTarget(nodes) → where a failed run's link lands; axisTicks(total); formatDuration, formatUsd, formatTokens, shortSha. In `run-companion.ts`, what the phone's run and step screens show: progressText, stopPoint (the failed or cancelled step), currentPath, rerunFrom, displayStep, stepList(run, nodes) → the rows to unfold (a stack's slices, reused steps in a row folded), runStepWarnings, stepFigures, lastMessage, logTail, transcriptTail and runActions(status, pause) → the main action and the one next to it.
 * @dependsOn ui-api-contract
 * @rejected Status rules inside each screen's markup: the derived states (cancelled, tempered, stale) are exactly the ones that drift when written twice.
 */
import type { InputSpec, NodeView, Pipeline, RerunPreview, Run, RunSummary, StepRun, TranscriptEntry } from '../../contract/ui-api-contract';

/** What the user sees as a status. `cancelled` and `stale` are derived; the engine stores neither. */
export type DisplayStatus = 'succeeded' | 'reused' | 'running' | 'paused' | 'failed' | 'cancelled' | 'pending' | 'skipped' | 'stale';

/**
 * The metal of a status, as the stylesheet's class letter: S bronze, U steel (tempered), L ember,
 * H banked ember (paused: still, never animated), F cracked red, C struck-through red, P unlit
 * ash, K dashed ash.
 */
export type Tone = 'S' | 'U' | 'L' | 'H' | 'F' | 'C' | 'P' | 'K';

export interface Display {
  readonly status: DisplayStatus;
  readonly tone: Tone;
  /** The status word shown in a pill. */
  readonly word: string;
  /** A suffix after the word (`forging`, `tempered`, `no events for 20 min`). */
  readonly aside?: string;
  /** The patch hammer: the node changed its parent's result instead of starting over. */
  readonly patched: boolean;
  /** How many warnings the steps gave themselves (a node's, a slice's or stack's sub-nodes', a run's). */
  readonly warned: number;
}

/** The node error of a step stopped by a cancel, and the run error of a cancelled run. */
const NODE_CANCELLED_ERROR = 'cancelled';
const RUN_CANCELLED_ERROR = 'the run was cancelled';

/** A running run this server doesn't own, with no sign of life for this long, is shown as stale. */
export const STALE_AFTER_MS = 20 * 60 * 1000;

const TONES: Readonly<Record<DisplayStatus, Tone>> = {
  succeeded: 'S', reused: 'U', running: 'L', paused: 'H', failed: 'F', cancelled: 'C', pending: 'P', skipped: 'K', stale: 'K',
};

function display(status: DisplayStatus, patched = false, aside?: string, warned = 0): Display {
  const asides: Partial<Record<DisplayStatus, string>> = { running: 'forging', reused: 'tempered' };
  const text = [aside ?? asides[status], patched ? 'patched' : undefined].filter(Boolean).join(' · ');
  return { status, tone: TONES[status], word: status, patched, warned, ...text !== '' ? { aside: text } : {} };
}

/** How a node looks. A stack has no warnings of its own: its row uses stackDisplay. */
export function displayNode(node: StepRun): Display {
  const patched = node.patchedFrom !== undefined;
  const warned = node.warnings?.length ?? 0;
  if (node.status === 'failed' && node.error === NODE_CANCELLED_ERROR) {
    return display('cancelled', patched, undefined, warned);
  }
  return display(node.status, patched, undefined, warned);
}

/** How a stack's row looks: its own status, with the warnings of every node under it. */
export function stackDisplay(stack: StepRun, nodes: readonly StepRun[]): Display {
  return { ...displayNode(stack), warned: warnedCount(nodes.filter(node => node.path.startsWith(`${stack.path}/`))) };
}

/** The step warnings of a node, in the order the step gave them, for the node detail. */
export function stepWarningRows(node: Pick<StepRun, 'warnings'>): readonly string[] {
  return node.warnings ?? [];
}

function warnedCount(nodes: readonly StepRun[]): number {
  return nodes.reduce((sum, node) => sum + (node.warnings?.length ?? 0), 0);
}

/** What tells whether a running run is still alive. */
export interface Liveness {
  readonly owned: boolean;
  /** ISO time the run was last seen to change. */
  readonly lastEventAt: string;
  readonly now: number;
}

/** How a run looks: cancelled from its error, stale when a foreign running run has gone quiet. */
export function displayRun(run: Run, liveness?: Liveness): Display {
  const patched = run.mode === 'patch';
  const warned = run.stepWarnings?.length ?? 0;
  if (run.status === 'failed' && run.error === RUN_CANCELLED_ERROR) {
    return display('cancelled', patched, undefined, warned);
  }
  if (run.status === 'running' && liveness !== undefined && isStale(liveness)) {
    return display('stale', patched, 'no events for 20 min', warned);
  }
  return display(run.status, patched, undefined, warned);
}

/** How a run summary looks in the list (it carries no error, so a cancelled run reads as failed). */
export function displaySummaryStatus(status: Run['status'], mode?: Run['mode']): Display {
  return display(status, mode === 'patch');
}

/** How every surface names a pending target chosen at launch (r28). */
export function pauseTargetText(after: string): string {
  return `Will pause after ${after}`;
}

/** How a run summary looks with its pause state: `paused · before X`, `running · pausing`, or `running · will pause after X`. */
export function displaySummary(
  summary: Pick<RunSummary, 'status' | 'pausedBefore' | 'pauseRequested' | 'pauseAfter'> & Partial<Pick<RunSummary, 'stepWarnings'>>, mode?: Run['mode'],
): Display {
  const patched = mode === 'patch';
  const warned = summary.stepWarnings ?? 0;
  if (summary.status === 'paused') {
    return display('paused', patched, summary.pausedBefore === undefined ? undefined : `before ${summary.pausedBefore}`, warned);
  }
  if (summary.status === 'running' && summary.pauseRequested === true) {
    return display('running', patched, 'pausing', warned);
  }
  if (summary.status === 'running' && summary.pauseAfter !== undefined) {
    return display('running', patched, `will pause after ${summary.pauseAfter}`, warned);
  }
  return display(summary.status, patched, undefined, warned);
}

function isStale(liveness: Liveness): boolean {
  if (liveness.owned) {
    return false;
  }
  const last = Date.parse(liveness.lastEventAt);
  return Number.isFinite(last) && liveness.now - last > STALE_AFTER_MS;
}

/** The latest time a run's record or nodes say something happened. */
export function lastActivity(run: Run, nodes: readonly StepRun[]): string {
  let latest = run.startedAt;
  for (const node of nodes) {
    for (const time of [node.startedAt, node.finishedAt]) {
      if (time !== undefined && time > latest) {
        latest = time;
      }
    }
  }
  return latest;
}

/**
 * A slice's look, from its sub-nodes: live wins, then failed, cancelled; all reused is tempered.
 * Inside a paused run (`runStatus`), a half-done slice is paused, not live.
 */
export function sliceDisplay(subNodes: readonly StepRun[], runStatus?: Run['status']): Display {
  const shown = sliceStatus(subNodes);
  const warned = warnedCount(subNodes);
  return { ...runStatus === 'paused' && shown.status === 'running' ? display('paused', shown.patched) : shown, warned };
}

function sliceStatus(subNodes: readonly StepRun[]): Display {
  const statuses = subNodes.map(node => displayNode(node).status);
  const patched = subNodes.some(node => node.patchedFrom !== undefined);
  const all = (status: DisplayStatus): boolean => statuses.length > 0 && statuses.every(s => s === status);
  if (statuses.length === 0) {
    return display('pending');
  }
  for (const status of ['running', 'failed', 'cancelled'] as const) {
    if (statuses.includes(status)) {
      return display(status, patched);
    }
  }
  for (const status of ['reused', 'skipped', 'pending'] as const) {
    if (all(status)) {
      return display(status, patched);
    }
  }
  if (statuses.every(s => s === 'succeeded' || s === 'reused')) {
    return display('succeeded', patched);
  }
  if (statuses.some(s => s === 'succeeded' || s === 'reused') && statuses.some(s => s === 'pending')) {
    return display('running', patched);
  }
  return display('skipped', patched);
}

/** A storage step-path split into its parts: `build/02-auth-api/implement`. */
export interface PathParts {
  readonly step: string;
  /** The slice key (`02-auth-api`). */
  readonly slice?: string;
  readonly sub?: string;
}

export function pathParts(path: string): PathParts {
  const [step = path, slice, sub] = path.split('/');
  return { step, ...slice !== undefined ? { slice } : {}, ...sub !== undefined ? { sub } : {} };
}

/** `build/02-auth-api/implement` → `build/02-auth-api`; undefined for a top-level node. */
export function slicePathOf(path: string): string | undefined {
  const parts = pathParts(path);
  return parts.slice !== undefined ? `${parts.step}/${parts.slice}` : undefined;
}

/** `02-auth-api` → 2 (1-based); undefined if the key carries no position. */
export function sliceIndex(key: string): number | undefined {
  const match = /^(\d+)-/.exec(key);
  return match?.[1] !== undefined ? Number(match[1]) : undefined;
}

/** `02-auth-api` → `auth-api`. */
export function sliceId(key: string): string {
  return key.replace(/^\d+-/, '');
}

/** A row of the run timeline: a top-level node, a stack's slice heading, or a slice's sub-node. */
export type TimelineRow =
  | { readonly kind: 'node'; readonly node: StepRun; readonly inSlice: boolean }
  | { readonly kind: 'slice'; readonly path: string; readonly key: string; readonly stack: string; readonly nodes: readonly StepRun[] };

/** The timeline's rows in run order: a slice heading before the first sub-node of each slice. */
export function timelineRows<N extends StepRun>(nodes: readonly N[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    const slicePath = slicePathOf(node.path);
    if (slicePath !== undefined && !seen.has(slicePath)) {
      seen.add(slicePath);
      const parts = pathParts(node.path);
      rows.push({
        kind: 'slice', path: slicePath, key: parts.slice ?? '', stack: parts.step,
        nodes: nodes.filter(n => slicePathOf(n.path) === slicePath),
      });
    }
    rows.push({ kind: 'node', node, inSlice: slicePath !== undefined });
  }
  return rows;
}

/** The sub-nodes of each slice of a stack, by slice key in run order. */
export function slicesOf<N extends StepRun>(nodes: readonly N[], stack: string): Map<string, N[]> {
  const slices = new Map<string, N[]>();
  for (const node of nodes) {
    const parts = pathParts(node.path);
    if (parts.step === stack && parts.slice !== undefined) {
      const list = slices.get(parts.slice) ?? [];
      list.push(node);
      slices.set(parts.slice, list);
    }
  }
  return slices;
}

/** The detail tabs a node offers, first one the default. */
export function tabsFor(node: Pick<StepRun, 'kind'> | 'slice'): readonly { readonly id: string; readonly label: string }[] {
  if (node === 'slice') {
    return [{ id: 'slice', label: 'Slice' }];
  }
  switch (node.kind) {
    case 'stack':
      return [{ id: 'br', label: 'Branches' }, { id: 'sl', label: 'Slices' }];
    case 'command':
      return [{ id: 'logs', label: 'Logs' }, { id: 'out', label: 'Outputs' }, { id: 'commits', label: 'Commits' }, { id: 'fp', label: 'Fingerprint' }];
    case 'agent':
      return [{ id: 'out', label: 'Outputs' }, { id: 'tx', label: 'Transcript' }, { id: 'ctx', label: 'Context' }, { id: 'commits', label: 'Commits' }, { id: 'fp', label: 'Fingerprint' }];
  }
}

/** One repo context file a node was given, as the Context tab lists it. */
export interface RepoContextRow {
  readonly label: string;
  /** The file as written in the pipeline, relative to the project root. */
  readonly file: string;
}

/**
 * The repo context a node was given, in the order the engine gave it: per git input in declared
 * order, its `context` files as written, each file once, minus a file the step also declares.
 * `repos` is the node's recorded `repos`; when absent (an older run) there is nothing to list,
 * since which repos a node had is the engine's decision, not the browser's.
 */
export function repoContextRows(pipeline: Pipeline, repos: readonly string[] | undefined, declaredFiles: readonly string[]): readonly RepoContextRow[] {
  if (repos === undefined) {
    return [];
  }
  const skip = new Set(declaredFiles);
  const rows: RepoContextRow[] = [];
  for (const input of Object.values(pipeline.inputs)) {
    if (input.type !== 'git' || !repos.includes(input.name)) {
      continue;
    }
    for (const file of input.context) {
      if (!skip.has(file)) {
        skip.add(file);
        rows.push({ label: `Context for repo ${input.name}: ${file.split('/').at(-1) ?? file}`, file });
      }
    }
  }
  return rows;
}

/** How far a run is: the nodes that do work (a stack only groups them), how many are over, and the one running now. */
export interface RunProgress<N extends StepRun = StepRun> {
  readonly done: number;
  readonly total: number;
  /** The last node running, or none. */
  readonly current: N | undefined;
}

/** A run's progress from its nodes: succeeded, reused and failed count as done. */
export function runProgress<N extends StepRun>(nodes: readonly N[]): RunProgress<N> {
  const leaves = nodes.filter(node => node.kind !== 'stack');
  return {
    done: leaves.filter(node => node.status === 'succeeded' || node.status === 'reused' || node.status === 'failed').length,
    total: leaves.length,
    current: leaves.filter(node => node.status === 'running').at(-1),
  };
}

/** Where a link into a run lands: a node and, when it has one worth opening, a tab. */
export interface RunTarget {
  readonly node: string;
  readonly tab?: string;
}

/**
 * Where a failed run's link lands: the node that cracked (the first failed agent or command node),
 * on its log: a command's Logs, an agent's Transcript.
 */
export function crackTarget(nodes: readonly StepRun[]): RunTarget | undefined {
  const cracked = nodes.find(node => node.status === 'failed' && node.kind !== 'stack');
  if (cracked === undefined) {
    return undefined;
  }
  return { node: cracked.path, tab: cracked.kind === 'command' ? 'logs' : 'tx' };
}

/** One transcript line as shown: assistant text, a one-line tool call, a tool error, or a log chunk. */
export type TranscriptLine =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool'; readonly tool: string; readonly input: string }
  | { readonly kind: 'error'; readonly text: string }
  | { readonly kind: 'log'; readonly stream: 'stdout' | 'stderr'; readonly text: string };

export function transcriptLine(entry: TranscriptEntry): TranscriptLine {
  if (entry.type === 'log') {
    return { kind: 'log', stream: entry.stream, text: entry.text };
  }
  if (entry.role === 'assistant') {
    return { kind: 'text', text: entry.text };
  }
  if (entry.text.startsWith('tool error:')) {
    return { kind: 'error', text: entry.text };
  }
  const space = entry.text.indexOf(' ');
  return space < 0
    ? { kind: 'tool', tool: entry.text, input: '' }
    : { kind: 'tool', tool: entry.text.slice(0, space), input: entry.text.slice(space + 1) };
}

/** Whether Cancel is shown, and whether it works (rule r23: only for runs this server owns). */
/** How a rerun preview's action on a node looks: reuse is tempered steel, patch carries the hammer. */
export function previewActionDisplay(action: RerunPreview['nodes'][number]['action']): Display {
  switch (action) {
    case 'reuse':
      return { status: 'reused', tone: 'U', word: 'reused', aside: 'tempered', patched: false, warned: 0 };
    case 'run':
      return { status: 'pending', tone: 'P', word: 'runs again', patched: false, warned: 0 };
    case 'patch':
      return { status: 'pending', tone: 'P', word: 'patched', patched: true, warned: 0 };
    case 'fresh':
      return { status: 'pending', tone: 'P', word: 'built fresh', patched: false, warned: 0 };
    case 'skip':
      return { status: 'skipped', tone: 'K', word: 'skipped', aside: 'after to', patched: false, warned: 0 };
  }
}

export interface CancelAction {
  readonly shown: boolean;
  readonly enabled: boolean;
  readonly hint?: string;
}

export function cancelAction(run: Run, owned: boolean): CancelAction {
  if (run.status === 'paused') {
    // A paused run has no process: the engine ends it, whoever started it.
    return { shown: true, enabled: true };
  }
  if (run.status !== 'running') {
    return { shown: false, enabled: false };
  }
  return owned
    ? { shown: true, enabled: true }
    : { shown: true, enabled: false, hint: 'Started from a terminal: cancel it with Ctrl-C there.' };
}

/** What the run header offers for pausing: Pause, a pending target with Undo (Pause now still offered), the pending request with Undo, or Resume. */
export type PauseAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'pause' }
  | { readonly kind: 'target'; readonly after: string }
  | { readonly kind: 'pausing'; readonly after?: string }
  | { readonly kind: 'resume'; readonly before?: string };

/**
 * The pause controls of a run. A pause works wherever the run executes, so ownership doesn't
 * matter. `labels` maps storage step-paths to the user form; `after` is the step running now.
 * A plain request wins over a target (Pause now replaces it).
 */
export function pauseAction(run: Run, pauseRequested: boolean, nodes: readonly Pick<NodeView, 'path' | 'kind' | 'status' | 'label'>[] = [], pauseAfter: string | null = null): PauseAction {
  const labelOf = (path: string): string => nodes.find(n => n.path === path)?.label ?? path;
  if (run.status === 'paused') {
    return run.pausedBefore === undefined ? { kind: 'resume' } : { kind: 'resume', before: labelOf(run.pausedBefore) };
  }
  if (run.status !== 'running') {
    return { kind: 'none' };
  }
  if (!pauseRequested) {
    return pauseAfter === null ? { kind: 'pause' } : { kind: 'target', after: pauseAfter };
  }
  const current = nodes.find(n => n.status === 'running' && n.kind !== 'stack');
  return current === undefined ? { kind: 'pausing' } : { kind: 'pausing', after: current.label };
}

/** `42s`, `4m 07s`, `1h 03m`; empty for undefined. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) {
    return '';
  }
  if (ms <= 0) {
    return '0s';
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  if (ms < 9950) {
    const tenths = Math.round(ms / 100);
    return tenths % 10 === 0 ? `${tenths / 10}s` : `${(tenths / 10).toFixed(1)}s`;
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${pad(seconds % 60)}s`;
  }
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

/** A tick on the timeline axis: its label and where it sits, as a share (0–1) of the axis. */
export interface AxisTick {
  readonly label: string;
  readonly at: number;
}

const TICK_STEPS_MS = [
  100, 200, 250, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000,
  7_200_000, 10_800_000, 21_600_000,
];

/**
 * The ticks of a timeline axis `totalMs` long: 0 and then a round step (100ms … 6h) chosen so there
 * are at most `maxTicks` ticks, each with a distinct label.
 */
export function axisTicks(totalMs: number, maxTicks = 5): readonly AxisTick[] {
  if (!(totalMs > 0)) {
    return [{ label: formatDuration(0), at: 0 }];
  }
  const step = TICK_STEPS_MS.find(candidate => totalMs / candidate < maxTicks) ?? Math.ceil(totalMs / (maxTicks - 1) / 3_600_000) * 3_600_000;
  const ticks: AxisTick[] = [];
  for (let at = 0; at <= totalMs; at += step) {
    // Round steps make the trailing unit zero: `15m`, not `15m 00s`.
    ticks.push({ label: formatDuration(at).replace(/ 00[sm]$/, ''), at: at / totalMs });
  }
  return ticks;
}

export function formatUsd(usd: number | undefined): string {
  return usd === undefined ? '' : `$${usd.toFixed(2)}`;
}

/** `262k in · 12k out`. */
export function formatTokens(tokens: { readonly input: number; readonly output: number } | undefined): string {
  if (tokens === undefined) {
    return '';
  }
  return `${compact(tokens.input)} in · ${compact(tokens.output)} out`;
}

export function shortSha(sha: string | undefined): string {
  return sha === undefined ? '' : sha.slice(0, 7);
}

/** `2026-12-25T08:12:03Z` → `Dec 25, 08:12` in the browser's time zone. */
export function formatTime(iso: string | undefined): string {
  if (iso === undefined) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

/** When a run started, as short as it reads: `14:02` today, else `Dec 30`, both in the browser's time zone. */
export function formatWhen(iso: string, now: number): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function compact(value: number): string {
  if (value >= 1e6) {
    return `${(value / 1e6).toFixed(1)}M`;
  }
  if (value >= 1000) {
    return `${Math.round(value / 1000)}k`;
  }
  return String(value);
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** How a run id reads: its name (the scoping doc's slug, or the whole id), its quiet tag and the full id. */
export interface RunName {
  readonly name: string;
  /** The 3-hex suffix; absent for a string that doesn't split as an id. */
  readonly tag?: string;
  readonly full: string;
}

/**
 * Splits a run id for display only: the last three dash-separated parts are the stamp
 * (`yyyymmdd-hhmm-xxx`), everything before them the slug. An old id has no slug and reads as itself.
 */
export function runName(id: string): RunName {
  const parts = id.split('-');
  const [date, time, tag] = parts.slice(-3);
  if (parts.length < 3 || !/^\d{8}$/.test(date ?? '') || !/^\d{4}$/.test(time ?? '') || !/^[0-9a-f]{3}$/.test(tag ?? '')) {
    return { name: id, full: id };
  }
  const slug = parts.slice(0, -3).join('-');
  return { name: slug === '' ? id : slug, ...tag !== undefined ? { tag } : {}, full: id };
}

/** A run's scoping doc as the header shows it: the file name the user gave and its full original path. */
export interface ScopingDoc {
  readonly name: string;
  readonly path: string;
}

/**
 * The run's scoping doc, picked like the engine's `scopingSlug`: the first required file input in the
 * pipeline's declaration order, else the first file input. Without the declarations, the first file
 * value in the run's inputs. Named after its original source (the run record keeps it as `source`; the
 * copy under `inputs/` is `path` and never shown); an `upload:<name>` source reads as `<name>`.
 */
export function scopingDoc(run: Pick<Run, 'inputs'>, declared?: readonly InputSpec[]): ScopingDoc | undefined {
  const files = (declared ?? []).filter(spec => spec.type === 'file');
  const pick = files.find(spec => spec.required) ?? files[0];
  const value = pick !== undefined
    ? run.inputs[pick.name]
    : declared === undefined ? Object.values(run.inputs).find(input => input.type === 'file') : undefined;
  if (value?.type !== 'file') {
    return undefined;
  }
  const original = (value as { readonly origin?: string }).origin ?? value.source;
  const path = original.startsWith('upload:') ? original.slice('upload:'.length) : original;
  const name = path.split(/[\\/]/).pop() ?? '';
  return name === '' ? undefined : { name, path: original };
}
