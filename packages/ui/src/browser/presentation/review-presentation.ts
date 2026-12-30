/**
 * @mechanic review-presentation
 * @responsibility Decide how a run's review is shown: the picker's groups, names and states for PRs and step outputs, the checks wording, the summary strip and the outputs progress.
 * @hides How a PR is named in the picker (`PR 2 of 3 · title`), how a step output is named (`build › 02 auth-api › implement › summary`) with its type, viewed tick (or its size when it is too large to show) and fix count, the Steps group above the PRs (and the `Steps` optgroup of the phone's select), which checks state a PR shows and its words, summing the strip over the PRs with changes, and the outputs progress (`outputs 3/9 viewed`), kept apart from the reviewed badge; the mode toggle (shown only for a run with a parent: `Changes since <parent run>` and `Whole feature`), each PR's comparison mark in parent mode (`new in this run`, `no changes since parent`, `carries changes from earlier slices`), the dropped parent slices (`dropped in this run`, not selectable), and the base-mismatch warning line (`base differs from <parent run>'s: this diff may include base changes`).
 * @interface Pure functions over ui-api-contract review shapes: prName, prState, checksView, reviewSummary, summaryParts, reviewButtonLabel, prCounts, noChangesReason, plural, stepOutputName, stepGroups, outputsProgress, modeToggle(run) → the two labels | none, comparisonMark(parent comparison) → mark | none, droppedRows(run review), baseWarning(parent comparison) → line | none.
 * @dependsOn ui-api-contract, output-presentation, node-presentation
 * @rejected Deciding this inside the review components: the summary strip and the review screen word the same counts, and only pure functions are tested without a browser.
 */
import { formatSize } from './output-presentation';
import { runName } from './node-presentation';
import type { ParentComparison, PrSummary, ReviewMode, ReviewChecks, RunReview, StepOutputEntry, StepOutputType, StepReviewList, StepReviewNode } from '../../contract/ui-api-contract';

/** `1 fix`, `2 fixes`, `0 files`: a count with its noun in the right number (`many` defaults to `one` + s). */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** How far dyffle's checks are, as the strip above the change list shows it. */
export interface ChecksView {
  readonly kind: 'ready' | 'indexing' | 'plain';
  readonly text: string;
  /** 0..1 while indexing, when dyffle reports file counts. */
  readonly fraction?: number;
}

export function checksView(repo: string, checks: ReviewChecks): ChecksView {
  switch (checks.status) {
    case 'ready':
      return { kind: 'ready', text: 'dyffle checks are in' };
    case 'unsupported':
      return { kind: 'plain', text: 'dyffle supports NestJS and Vue: showing the plain diff, without checks' };
    case 'failed':
      return { kind: 'plain', text: `dyffle couldn't analyse ${repo}${checks.message !== undefined ? ` (${checks.message})` : ''}: showing the plain diff, without checks` };
    case 'indexing': {
      const progress = checks.progress;
      const counted = progress?.done !== undefined && progress.total !== undefined && progress.total > 0;
      const files = counted ? `: ${progress.done ?? 0} / ${progress.total ?? 0} files` : '';
      const text = progress === undefined || progress.phase === 'queued'
        ? `Waiting to index ${repo}`
        : progress.phase === 'base' ? `Indexing ${repo}${files}` : `Analysing the change in ${repo}${files}`;
      return {
        kind: 'indexing',
        text: `${text}. The plain diff is usable meanwhile.`,
        ...counted ? { fraction: Math.min(1, (progress.done ?? 0) / (progress.total ?? 1)) } : {},
      };
    }
  }
}

/** What the run header's strip says about a run's PRs. */
export interface ReviewSummary {
  /** At least one PR has changes. */
  readonly changed: boolean;
  /** PRs with changes. */
  readonly prs: number;
  /** Repos with changes, in run order, each once. */
  readonly repos: readonly string[];
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
  /** Changed symbols over the repos whose checks are in; undefined when none are. */
  readonly symbols?: number;
  readonly needsLook: number;
  readonly untested: number;
  /** Some repo is still being indexed. */
  readonly indexing: boolean;
  readonly partial: boolean;
}

export function reviewSummary(review: RunReview): ReviewSummary {
  const changed = review.prs.filter(pr => pr.files > 0);
  const counted = changed.filter(pr => pr.counts !== undefined);
  const sum = (pick: (pr: PrSummary) => number, prs: readonly PrSummary[] = changed): number => prs.reduce((total, pr) => total + pick(pr), 0);
  const symbols = (pr: PrSummary): number => (pr.counts?.symbols.added ?? 0) + (pr.counts?.symbols.modified ?? 0) + (pr.counts?.symbols.removed ?? 0);
  return {
    changed: changed.length > 0,
    prs: changed.length,
    repos: [...new Set(changed.map(pr => pr.repo))],
    files: sum(pr => pr.files),
    additions: sum(pr => pr.additions),
    deletions: sum(pr => pr.deletions),
    ...counted.length > 0 ? { symbols: sum(symbols, counted) } : {},
    needsLook: sum(pr => pr.counts?.needsLook ?? 0, counted),
    untested: sum(pr => pr.counts?.untested ?? 0, counted),
    indexing: changed.some(pr => pr.checks.status === 'indexing'),
    partial: review.partial,
  };
}

/** How the picker names a PR: `PR 2 of 3 · API` for a slice's PR, else `whole run`. `total`: the PRs of its repo. */
export function prName(pr: PrSummary, total: number): string {
  if (pr.slice === undefined) {
    return 'whole run';
  }
  return `PR ${pr.slice.index} of ${Math.max(total, pr.slice.index)} · ${pr.slice.title ?? pr.slice.id}`;
}

/** A PR's state in the picker: dyffle still indexing it, its checks in, or a plain diff (no checks). */
export function prState(pr: PrSummary): { readonly kind: ChecksView['kind']; readonly label: string } {
  switch (pr.checks.status) {
    case 'indexing':
      return { kind: 'indexing', label: 'indexing' };
    case 'ready':
      return { kind: 'ready', label: 'checks ready' };
    case 'failed':
    case 'unsupported':
      return { kind: 'plain', label: 'plain diff' };
  }
}

/** A PR's counts in the picker: `no changes`, `1 file +3 −1`, or with checks `2 symbols · 1 ⚠`. */
export function prCounts(pr: PrSummary): string {
  if (pr.files === 0) {
    return 'no changes';
  }
  if (pr.counts === undefined) {
    return `${plural(pr.files, 'file')} +${pr.additions} −${pr.deletions}`;
  }
  const symbols = pr.counts.symbols.added + pr.counts.symbols.modified + pr.counts.symbols.removed;
  return `${plural(symbols, 'symbol')}${pr.counts.needsLook > 0 ? ` · ${pr.counts.needsLook} ⚠` : ''}`;
}

/**
 * The run header's review action: `Review so far ▸` while the run runs, `Review changes ▸` when a PR
 * has changes (or the PR list is still loading), else `Review outputs ▸`: a run without code changes
 * or without repos still has its step outputs to review.
 */
export function reviewButtonLabel(status: RunReview['runStatus'], hasRepos: boolean, summary: ReviewSummary | null): string {
  if (status === 'running') {
    return 'Review so far ▸';
  }
  return hasRepos && (summary === null || summary.changed) ? 'Review changes ▸' : 'Review outputs ▸';
}

/** The strip's sentence parts, e.g. `3 PRs`, `8 changed symbols in backend and frontend`, `2 need a look`. */
export function summaryParts(summary: ReviewSummary): string[] {
  if (!summary.changed) {
    return [summary.partial ? 'no code committed yet' : 'this run changed no code'];
  }
  const where = summary.repos.length === 1 ? summary.repos[0] ?? '' : `${summary.repos.slice(0, -1).join(', ')} and ${summary.repos.at(-1) ?? ''}`;
  const parts = [
    plural(summary.prs, 'PR'),
    summary.symbols !== undefined
      ? `${plural(summary.symbols, 'changed symbol')} in ${where}`
      : `${plural(summary.files, 'changed file')} in ${where} (+${summary.additions} −${summary.deletions})`,
  ];
  if (summary.needsLook > 0) {
    parts.push(`${summary.needsLook} need${summary.needsLook === 1 ? 's' : ''} a look`);
  }
  if (summary.untested > 0) {
    parts.push(`${plural(summary.untested, 'change')} no test reaches`);
  }
  if (summary.indexing) {
    parts.push('checks are indexing');
  }
  return parts;
}

/** Why a PR has nothing to review. */
export function noChangesReason(summary: PrSummary): string {
  if (summary.partial) {
    return `Nothing is committed to ${summary.repo} yet. The review fills in as steps commit.`;
  }
  if (summary.parent?.relation === 'unchanged') {
    return `This PR is the same as in ${runName(summary.parent.parentRunId).name}: the rerun changed nothing here. Switch to Whole feature to see all of it.`;
  }
  return summary.commits === 0
    ? `This run changed no code in ${summary.repo}: no step committed to it (a step with git: commit: none, or one that changed nothing).`
    : `The run's ${plural(summary.commits, 'commit')} in ${summary.repo} add up to no change against ${summary.base}.`;
}

// ---- the Steps group --------------------------------------------------------------------------

/** A slice key as the picker says it: `02-auth-api` → `02 auth-api`. */
function sliceWords(key: string): string {
  return key.replace('-', ' ');
}

/**
 * A step output's full name, for the select, prev / next and the main pane:
 * `scope › scope.md`, or inside a stack `build › 02 auth-api › implement › summary`.
 */
export function stepOutputName(path: string, output: string): string {
  const [stack, slice, sub] = path.split('/');
  return sub !== undefined && stack !== undefined && slice !== undefined
    ? `${stack} › ${sliceWords(slice)} › ${sub} › ${output}`
    : `${path} › ${output}`;
}

/** One output row of the Steps group. */
export interface StepOutputRow {
  readonly type: 'output';
  readonly path: string;
  readonly output: string;
  /** The row's name: the output's, prefixed with the sub-step inside a stack (`implement › summary`). */
  readonly name: string;
  /** The type badge (`md`, `sum`, `json`, `slices`, `text`) and its colour class (`md`, `sl` or none). */
  readonly badge: string;
  readonly badgeClass: string;
  readonly viewed: boolean;
  readonly exists: boolean;
  /** Over the shown limit: it opens as a note with Open raw, and can't be viewed, so it shows its size instead of a tick. */
  readonly tooLarge: boolean;
  /** Its size (`1.2 MB`) when it is too large to show. */
  readonly size?: string;
  /** The step didn't run (yet): the row is greyed, not struck through as a missing output. */
  readonly ran: boolean;
  /** Under a stack's slice. */
  readonly nested: boolean;
}

/** A row of the Steps group, in run order: a node, a stack, a stack's slice, or an output. */
export type StepRow =
  | { readonly type: 'node'; readonly path: string; readonly label: string; readonly status: StepReviewNode['status']; readonly fixes: number }
  | { readonly type: 'stack'; readonly path: string; readonly label: string; readonly status: StepReviewNode['status'] }
  /** `fixes`: the fixes of the slice's nodes (a stack lists no row per sub-step). */
  | { readonly type: 'slice'; readonly key: string; readonly label: string; readonly title?: string; readonly fixes: number }
  | StepOutputRow;

const BADGES: Readonly<Record<StepOutputType, string>> = { md: 'md', summary: 'sum', json: 'json', slices: 'slices', text: 'text' };

function outputRow(node: StepReviewNode, output: StepOutputEntry, nested: boolean): StepOutputRow {
  const sub = node.path.split('/')[2];
  return {
    type: 'output',
    path: node.path,
    output: output.name,
    name: nested && sub !== undefined ? `${sub} › ${output.name}` : output.name,
    badge: BADGES[output.type],
    badgeClass: output.type === 'md' || output.type === 'summary' ? 'md' : output.type === 'slices' ? 'sl' : '',
    viewed: output.viewed,
    exists: output.exists,
    tooLarge: output.tooLarge !== undefined,
    ...output.tooLarge !== undefined ? { size: formatSize(output.tooLarge.bytes) } : {},
    ran: node.status !== 'pending' && node.status !== 'running' && node.status !== 'skipped',
    nested,
  };
}

/** The Steps group's rows in run order: each node and its outputs, a stack's slices nested under it. */
export function stepGroups(list: StepReviewList): readonly StepRow[] {
  return list.entries.flatMap((entry): StepRow[] => entry.type === 'node'
    ? [
      { type: 'node', path: entry.path, label: entry.label, status: entry.status, fixes: entry.fixes },
      ...entry.outputs.map(output => outputRow(entry, output, false)),
    ]
    : [
      { type: 'stack', path: entry.path, label: entry.label, status: entry.status },
      ...entry.slices.flatMap((slice): StepRow[] => [
        {
          type: 'slice', key: slice.key, label: sliceWords(slice.key), ...slice.title !== undefined ? { title: slice.title } : {},
          fixes: slice.nodes.reduce((sum, node) => sum + node.fixes, 0),
        },
        ...slice.nodes.flatMap(node => node.outputs.map(output => outputRow(node, output, true))),
      ]),
    ]);
}

/** The Steps group's header count, `outputs 3/9 viewed`: never part of the reviewed badge. */
export function outputsProgress(list: StepReviewList): string {
  return `outputs ${list.progress.viewed}/${list.progress.present} viewed`;
}

// ---- the review mode (a rerun against its parent) ------------------------------------------

/** The mode toggle's two choices, in the order shown. */
export interface ModeToggle {
  readonly options: readonly { readonly mode: ReviewMode; readonly label: string }[];
}

/** The toggle of a rerun's review: `Whole feature` and `Changes since <parent run>`; none for a run without a parent. */
export function modeToggle(review: Pick<RunReview, 'parentRunId'>): ModeToggle | undefined {
  if (review.parentRunId === undefined) {
    return undefined;
  }
  return {
    options: [
      { mode: 'whole', label: 'Whole feature' },
      { mode: 'parent', label: `Changes since ${runName(review.parentRunId).name}` },
    ],
  };
}

/** A PR's mark in parent mode: what sets it apart from a plain diff against the parent. */
export interface ComparisonMark {
  readonly kind: 'new' | 'unchanged' | 'carried';
  readonly text: string;
}

/** `no changes since parent`, `new in this run` or `carries changes from earlier slices`; none for a plain compared PR or in whole mode. */
export function comparisonMark(comparison: ParentComparison | undefined): ComparisonMark | undefined {
  if (comparison === undefined) {
    return undefined;
  }
  if (comparison.relation === 'unchanged') {
    return { kind: 'unchanged', text: 'no changes since parent' };
  }
  if (comparison.relation === 'new') {
    return { kind: 'new', text: 'new in this run' };
  }
  return comparison.carried === 'none' ? undefined : { kind: 'carried', text: 'carries changes from earlier slices' };
}

/** A parent slice no PR of this run matches, as the picker lists it (never selectable). */
export interface DroppedRow {
  readonly key: string;
  readonly repo: string;
  readonly name: string;
  readonly mark: string;
}

/** The dropped parent slices in the parent's stack order, per repo: `PR 3 · title`, `dropped in this run`. */
export function droppedRows(review: Pick<RunReview, 'dropped'>): readonly DroppedRow[] {
  return (review.dropped ?? []).map(slice => ({
    key: `${slice.repo}:${slice.sliceId}`,
    repo: slice.repo,
    name: `PR ${slice.index} · ${slice.title ?? slice.sliceId}`,
    mark: 'dropped in this run',
  }));
}

/** The warning line of a PR whose repo's base moved since the parent; none when the bases agree. */
export function baseWarning(comparison: ParentComparison | undefined): string | undefined {
  if (comparison?.baseMismatch === undefined) {
    return undefined;
  }
  return `base differs from ${runName(comparison.parentRunId).name}'s: this diff may include base changes`;
}
