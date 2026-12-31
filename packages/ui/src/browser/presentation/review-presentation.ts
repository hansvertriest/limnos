/**
 * @mechanic review-presentation
 * @responsibility Decide how a run's review is shown: the picker's groups, names and states for PRs and step outputs, the checks wording, the summary strip, the outputs progress, the phone overview's progress, the review base toggle and a PR's base fallback note.
 * @hides How a PR is named in the picker (`PR 2 of 3 · title`), how a step output is named (`build › 02 auth-api › implement › summary`) with its type, viewed tick (or its size when it is too large to show) and fix count, the Steps group above the PRs (and the `Steps` optgroup of the phone's select), which checks state a PR shows and its words, summing the strip over the PRs with changes, and the outputs progress (`outputs 3/9 viewed`), kept apart from the reviewed badge; the phone overview's progress, per PR its fix count and whether its review is finished (both from the run's fixes: a PR not in them has no fixes and isn't finished, and until they are loaded both read as unknown, never as none) and over the run the PRs finished and the outputs viewed; and what Continue opens (the first PR in stack order that has changes and whose review isn't finished, then the first output in run order that can be shown and isn't viewed, else none; none while a PR has changes and the run's fixes are unknown); whether the run-wide base toggle shows and how its options read (the parent as "vs patch branch" or "vs parent run" by the parent's mode, the run base as "vs <base ref>", or "vs run base" when the repos start from different refs), and the note of a PR whose parent base fell back.
 * @interface Pure functions over ui-api-contract review shapes: prName, prState, checksView, reviewSummary, summaryParts, reviewButtonLabel, prCounts, noChangesReason, plural, stepOutputName, stepGroups, outputsProgress, overviewProgress(run review, step review list, run fixes or none yet) → { prs (per PR its fixes and finished, or unknown), finished of total, outputs viewed of present }, continueSubject(run review, step review list, run fixes or none yet) → a PR, a step output or none, baseToggle, baseFallbackNote.
 * @dependsOn ui-api-contract, output-presentation
 * @rejected Deciding this inside the review components: the summary strip and the review screen word the same counts, and only pure functions are tested without a browser.
 */
import { formatSize } from './output-presentation';
import type { PrSummary, ReviewBase, ReviewChecks, RunFixes, RunReview, StepOutputEntry, StepOutputType, StepReviewList, StepReviewNode } from '../../contract/ui-api-contract';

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
  if (summary.resolvedBase.used === 'parent') {
    const parent = summary.resolvedBase.label === 'vs patch branch' ? 'the patch branch' : 'the parent run';
    return `No change against ${parent}: this PR's code is the same as ${parent}'s${summary.partial ? ' so far' : ''}.`;
  }
  if (summary.partial) {
    return `Nothing is committed to ${summary.repo} yet. The review fills in as steps commit.`;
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

// ---- the review base --------------------------------------------------------------------------

/** One option of the base toggle. */
export interface BaseOption {
  readonly base: ReviewBase;
  readonly label: string;
  /** The base the PRs are shown against. */
  readonly on: boolean;
}

/**
 * The run-wide base toggle, or null when the run offers no parent base. The parent's option first
 * ("vs patch branch" for a patch parent, "vs parent run" for a reforge one), then the run base: "vs
 * <base ref>" from `runBases` (each repo's base as the run started from it), "vs run base" when the
 * repos differ or aren't known yet.
 */
export function baseToggle(review: Pick<RunReview, 'base'>, runBases: readonly string[]): readonly BaseOption[] | null {
  const offer = review.base;
  if (!offer.offered || offer.parent === undefined) {
    return null;
  }
  const refs = [...new Set(runBases)];
  const runLabel = refs.length === 1 ? `vs ${refs[0] ?? ''}` : 'vs run base';
  return [
    { base: 'parent', label: offer.parent.mode === 'patch' ? 'vs patch branch' : 'vs parent run', on: offer.shown === 'parent' },
    { base: 'run', label: runLabel, on: offer.shown === 'run' },
  ];
}

/**
 * Why a PR isn't shown against the parent run although the review asked for it: `new in this run:
 * vs main` (the slice or repo is new), `parent's commit is gone: vs main`, or `couldn't replay the
 * parent's slice: vs parent's slice tip`. Undefined without a fallback.
 */
export function baseFallbackNote(pr: Pick<PrSummary, 'resolvedBase'>): string | undefined {
  const resolved = pr.resolvedBase;
  if (resolved.fallback === undefined) {
    return undefined;
  }
  if (resolved.fallback === 'parent-conflict') {
    return "couldn't replay the parent's slice: vs parent's slice tip";
  }
  return resolved.fallback === 'parent-gone' ? `parent's commit is gone: ${resolved.label}` : `new in this run: ${resolved.label}`;
}

// ---- the phone's review -----------------------------------------------------------------------

/** A PR's title where its repo and place are said next to it: `2 · Auth API` for a slice's PR, else its repo. */
export function prTitle(pr: PrSummary): string {
  return pr.slice === undefined ? pr.repo : `${pr.slice.index} · ${pr.slice.title ?? pr.slice.id}`;
}

/** What dyffle's checks say of a PR in two or three words: `4 need a look`, `checks ready`, `indexing`, `plain diff`. */
export function prChecks(pr: PrSummary): { readonly kind: ChecksView['kind'] | 'look'; readonly label: string } {
  const look = pr.counts?.needsLook ?? 0;
  return pr.checks.status === 'ready' && look > 0 ? { kind: 'look', label: `${look} need${look === 1 ? 's' : ''} a look` } : prState(pr);
}

/**
 * The quiet line under an open PR's title, the first that applies: why it isn't shown against the
 * parent, how far its checks are (`hot`: worth noticing), else its repo and place in the stack.
 */
export function prLine(pr: PrSummary, total: number): { readonly text: string; readonly hot: boolean } {
  const note = baseFallbackNote(pr);
  if (note !== undefined) {
    return { text: note, hot: true };
  }
  if (pr.files === 0) {
    return { text: `${pr.repo} · no changes`, hot: false };
  }
  if (pr.checks.status === 'indexing') {
    const { done, total: files } = pr.checks.progress ?? {};
    return { text: done !== undefined && files !== undefined && files > 0 ? `checks indexing, ${done} of ${files} files` : 'checks indexing', hot: true };
  }
  const place = pr.slice === undefined ? 'whole run' : `${pr.repo} · PR ${pr.slice.index} of ${Math.max(total, pr.slice.index)}`;
  return { text: pr.checks.status === 'ready' ? place : `${place} · plain diff`, hot: false };
}

/** How far one PR's review is, on the phone's overview; without `fixes` and `finished` while they are unknown. */
export interface PrProgress {
  readonly pr: string;
  readonly fixes?: number;
  readonly finished?: boolean;
}

/** How far a run's review is: per PR, the PRs with changes that are finished, and the outputs viewed. */
export interface OverviewProgress {
  readonly prs: readonly PrProgress[];
  /** The finished PRs of `total`; undefined until the run's fixes are known. */
  readonly finished: number | undefined;
  /** The PRs with changes: one without has nothing to finish. */
  readonly total: number;
  readonly outputs: { readonly viewed: number; readonly present: number };
}

/**
 * The phone overview's progress. A PR the run's fixes don't name has no fixes and isn't finished;
 * without the fixes (not read yet) every PR is unknown, never "no fixes".
 */
export function overviewProgress(review: RunReview | null, steps: StepReviewList | null, fixes: RunFixes | undefined): OverviewProgress {
  const prs = (review?.prs ?? []).map((pr): PrProgress => {
    if (fixes === undefined) {
      return { pr: pr.id };
    }
    const own = fixes.prs.find(candidate => candidate.pr === pr.id);
    return { pr: pr.id, fixes: own?.fixes.length ?? 0, finished: own?.done ?? false };
  });
  const changed = new Set((review?.prs ?? []).filter(pr => pr.files > 0).map(pr => pr.id));
  return {
    prs,
    finished: fixes === undefined ? undefined : prs.filter(pr => changed.has(pr.pr) && pr.finished === true).length,
    total: changed.size,
    outputs: steps?.progress ?? { viewed: 0, present: 0 },
  };
}

/** A PR, or one output of a step, as the review shows it. */
export type ContinueSubject =
  | { readonly kind: 'pr'; readonly pr: string }
  | { readonly kind: 'step'; readonly path: string; readonly output: string };

/**
 * What Continue opens: the first PR in stack order that has changes and isn't finished, then the
 * first output that isn't viewed and can be shown. None when nothing is left, or while a PR has
 * changes and the run's fixes are unknown: which comes first isn't known then.
 */
export function continueSubject(review: RunReview | null, steps: StepReviewList | null, fixes: RunFixes | undefined): ContinueSubject | undefined {
  const progress = overviewProgress(review, steps, fixes);
  if (progress.total > 0 && fixes === undefined) {
    return undefined;
  }
  const pr = review?.prs.find((candidate, i) => candidate.files > 0 && progress.prs[i]?.finished !== true);
  if (pr !== undefined) {
    return { kind: 'pr', pr: pr.id };
  }
  const output = steps === null
    ? undefined
    : stepGroups(steps).find((row): row is StepOutputRow => row.type === 'output' && row.exists && !row.tooLarge && !row.viewed);
  return output === undefined ? undefined : { kind: 'step', path: output.path, output: output.output };
}
