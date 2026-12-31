/**
 * The pure half of review-store: one reducer from the PR list, the step list and the user's pick to
 * review-state, plus what the store and the screen derive from it (the subject shown, its
 * neighbours, the picker's groups, when to poll). No I/O.
 * @mechanic review-store
 */
import { parseSubjectKey, subjectKey } from '../../contract/ui-api-contract';
import type { OutputReview, PrSummary, ReviewBase, RunReview, StepOutputEntry, StepReviewList, StepReviewNode } from '../../contract/ui-api-contract';
import type { ReviewShown, ReviewState } from './review-state';

export type ReviewAction =
  | { readonly type: 'list'; readonly review: RunReview }
  /** The review base asked for changed (null: the run's default); the PR list of the new base follows. */
  | { readonly type: 'base'; readonly base: ReviewBase | null }
  | { readonly type: 'list-failed'; readonly message: string; readonly missing: boolean }
  | { readonly type: 'steps'; readonly steps: StepReviewList }
  | { readonly type: 'steps-failed'; readonly message: string }
  /** The URL or a click picked a subject; undefined for the default (the first PR with changes). */
  | { readonly type: 'select'; readonly shown: ReviewShown | undefined }
  /** A step's review was saved (a viewed mark set, a comment added): its outputs' marks and counts follow. */
  | { readonly type: 'step-review'; readonly review: OutputReview }
  /** A step's buddy logged, edited or removed a fix: the picker's fix count of that step follows. */
  | { readonly type: 'step-fixes'; readonly path: string; readonly count: number };

/** Folds the lists and picks into review-state (a Reducer: state in, new state out). */
export class ReviewReducer {
  public initial(runId: string, shown?: ReviewShown, base?: ReviewBase): ReviewState {
    return { runId, list: null, base: base ?? null, listError: null, steps: null, stepsError: null, shown: shown ?? null };
  }

  public reduce(state: ReviewState, action: ReviewAction): ReviewState {
    switch (action.type) {
      case 'list':
        return resolved({ ...state, list: action.review, listError: null });
      case 'base':
        return { ...state, base: action.base };
      case 'list-failed':
        return resolved({ ...state, listError: { message: action.message, missing: action.missing } });
      case 'steps':
        return resolved({ ...state, steps: action.steps, stepsError: null });
      case 'steps-failed':
        return resolved({ ...state, stepsError: action.message });
      case 'select':
        return resolved({ ...state, shown: action.shown ?? null }, true);
      case 'step-review':
        return state.steps === null ? state : { ...state, steps: withStepReview(state.steps, action.review) };
      case 'step-fixes':
        return state.steps === null ? state : { ...state, steps: withStepFixes(state.steps, action.path, action.count) };
    }
  }
}

/** The step list with one node's viewed marks and comment counts as its saved review has them, and the progress recounted. */
export function withStepReview(list: StepReviewList, review: OutputReview): StepReviewList {
  const apply = (node: StepReviewNode): StepReviewNode => node.path !== review.path
    ? node
    : {
      ...node,
      outputs: node.outputs.map(output => ({
        ...output,
        viewed: output.exists && review.viewed.includes(output.name),
        comments: review.comments.filter(comment => comment.output === output.name).length,
      })),
    };
  const entries = list.entries.map(entry => entry.type === 'node'
    ? apply(entry)
    : { ...entry, slices: entry.slices.map(slice => ({ ...slice, nodes: slice.nodes.map(apply) })) });
  const outputs = stepNodes({ ...list, entries }).flatMap(node => node.outputs).filter(output => output.exists && output.tooLarge === undefined);
  return { ...list, entries, progress: { viewed: outputs.filter(output => output.viewed).length, present: outputs.length } };
}

/** The step list with one node's fix count as its buddy's fix list has it; the same list when nothing changes. */
export function withStepFixes(list: StepReviewList, path: string, count: number): StepReviewList {
  const node = stepNodes(list).find(n => n.path === path);
  if (node === undefined || node.fixes === count) {
    return list;
  }
  const apply = (n: StepReviewNode): StepReviewNode => n.path === path ? { ...n, fixes: count } : n;
  const entries = list.entries.map(entry => entry.type === 'node'
    ? apply(entry)
    : { ...entry, slices: entry.slices.map(slice => ({ ...slice, nodes: slice.nodes.map(apply) })) });
  return { ...list, entries };
}

/** The state with its wanted subject resolved against the lists in; `fresh`: a new pick (null asks for the default). */
function resolved(state: ReviewState, fresh = false): ReviewState {
  const shown = resolveShown(state, state.shown, fresh);
  return sameShown(shown, state.shown) ? state : { ...state, shown };
}

function sameShown(a: ReviewShown | null, b: ReviewShown | null): boolean {
  return a === b || (a !== null && b !== null && subjectOf(a) === subjectOf(b) && outputOf(a) === outputOf(b));
}

/**
 * The subject a wanted one stands for in the lists: that PR (a bare `<repo>` finds the repo's first
 * PR) or that step output (a step without an output name, or with an unknown one, its first output);
 * else, once the PR list is in, the first PR with changes, else the first step output, else the first
 * PR (a PR list that failed counts as none). A wanted subject whose list isn't in yet stays as it is; a resolved one is kept unless `fresh`.
 */
export function resolveShown(state: Pick<ReviewState, 'list' | 'listError' | 'steps' | 'stepsError'>, wanted: ReviewShown | null, fresh = true): ReviewShown | null {
  const prs = prsOf(state);
  if (wanted?.kind === 'pr') {
    if (prs === undefined) {
      return wanted;
    }
    const pr = prs.find(p => p.id === wanted.pr) ?? prs.find(p => p.repo === wanted.pr);
    if (pr !== undefined) {
      return { kind: 'pr', pr: pr.id };
    }
  }
  if (wanted?.kind === 'step') {
    if (state.steps === null && state.stepsError === null) {
      return wanted;
    }
    const node = stepNodes(state.steps).find(n => n.path === wanted.path);
    if (node !== undefined) {
      const output = node.outputs.find(o => o.name === wanted.output) ?? node.outputs[0];
      return { kind: 'step', path: node.path, ...output !== undefined ? { output: output.name } : {} };
    }
  }
  if (!fresh && wanted !== null && prs === undefined) {
    return wanted;
  }
  return fallback(state);
}

/** The PRs to resolve against: undefined until the list is in, none when it failed to load (the Steps group stays usable). */
function prsOf(state: Pick<ReviewState, 'list' | 'listError'>): readonly PrSummary[] | undefined {
  return state.list?.prs ?? (state.listError === null ? undefined : []);
}

/** The default subject: the first PR with changes, else the first step output, else the first PR; null until the PR list (and, without a PR with changes, the step list or its failure) is in. */
function fallback(state: Pick<ReviewState, 'list' | 'listError' | 'steps' | 'stepsError'>): ReviewShown | null {
  const prs = prsOf(state);
  if (prs === undefined) {
    return null;
  }
  const changed = prs.find(pr => pr.files > 0);
  if (changed !== undefined) {
    return { kind: 'pr', pr: changed.id };
  }
  if (state.steps === null && state.stepsError === null) {
    return null;
  }
  const first = stepNodes(state.steps).find(node => node.outputs.length > 0);
  if (first !== undefined) {
    return { kind: 'step', path: first.path, output: first.outputs[0]?.name ?? 'summary' };
  }
  return prs[0] !== undefined ? { kind: 'pr', pr: prs[0].id } : null;
}

/** The subject key of what is shown (a PR's id, `~steps/<path>`): what the buddy and the URL name. */
export function subjectOf(shown: ReviewShown): string {
  return shown.kind === 'pr' ? subjectKey({ kind: 'pr', pr: shown.pr }) : subjectKey({ kind: 'step', path: shown.path });
}

function outputOf(shown: ReviewShown): string | undefined {
  return shown.kind === 'step' ? shown.output : undefined;
}

/** What the URL's `subject` (a subject key) and `output` ask for; undefined for none or a key that names nothing. */
export function shownFromUrl(subject: string | undefined, output: string | undefined): ReviewShown | undefined {
  const ref = subject === undefined ? undefined : parseSubjectKey(subject);
  if (ref === undefined) {
    return undefined;
  }
  return ref.kind === 'pr' ? { kind: 'pr', pr: ref.pr } : { kind: 'step', path: ref.path, ...output !== undefined ? { output } : {} };
}

/** The URL's `subject` and `output` for a subject shown. */
export function shownToUrl(shown: ReviewShown): { readonly subject: string; readonly output?: string } {
  const output = outputOf(shown);
  return { subject: subjectOf(shown), ...output !== undefined ? { output } : {} };
}

/** A review route as review links write it: the router's review route, spelled out so state stays free of the router. */
export interface ReviewLink {
  readonly screen: 'review';
  readonly runId: string;
  readonly subject?: string;
  readonly output?: string;
  readonly view?: 'diff' | 'classic';
  readonly base?: ReviewBase;
}

/**
 * Where a pick in the review goes: the same review with another subject (none: the default), a PR in
 * another dyffle `view` (a step has none), and the base asked for kept, so a pick doesn't reset it to
 * the default. `base` overrides it: the toggle's pick, or null to drop it.
 */
export function reviewLink(state: Pick<ReviewState, 'runId' | 'base'>, shown?: ReviewShown, view?: 'diff' | 'classic', base?: ReviewBase | null): ReviewLink {
  const asked = base === undefined ? state.base : base;
  return {
    screen: 'review',
    runId: state.runId,
    ...shown !== undefined ? shownToUrl(shown) : {},
    ...view === 'classic' && shown?.kind !== 'step' ? { view } : {},
    ...asked !== null ? { base: asked } : {},
  };
}

/**
 * The URL names a base the store dropped: a 422 (the run offers no parent) fell back to the default,
 * so the URL, the source of truth, has to stop saying it. Read after the store took the URL's base.
 */
export function urlBaseStale(urlBase: ReviewBase | undefined, state: Pick<ReviewState, 'base'>): boolean {
  return urlBase !== undefined && state.base === null;
}

/** Every listed node of the Steps group in run order, a stack's sub-steps slice by slice. */
export function stepNodes(list: StepReviewList | null): readonly StepReviewNode[] {
  return (list?.entries ?? []).flatMap(entry => entry.type === 'node' ? [entry] : entry.slices.flatMap(slice => slice.nodes));
}

/** The step output shown, with its node. */
export function selectedOutput(state: ReviewState): { readonly node: StepReviewNode; readonly output: StepOutputEntry | undefined } | undefined {
  const shown = state.shown;
  if (shown?.kind !== 'step') {
    return undefined;
  }
  const node = stepNodes(state.steps).find(n => n.path === shown.path);
  return node === undefined ? undefined : { node, output: node.outputs.find(o => o.name === shown.output) };
}

/** The PR shown, once the list is in. */
export function selectedPr(state: ReviewState): PrSummary | undefined {
  const shown = state.shown;
  return shown?.kind === 'pr' ? state.list?.prs.find(pr => pr.id === shown.pr) : undefined;
}

/**
 * The subjects before and after the one shown, in the picker's order: every step output (run order),
 * then the PRs (repo by repo, slices in stack order).
 */
export function neighbours(state: ReviewState): { readonly prev?: ReviewShown; readonly next?: ReviewShown } {
  const all: ReviewShown[] = [
    ...stepNodes(state.steps).flatMap(node => node.outputs.map(o => ({ kind: 'step' as const, path: node.path, output: o.name }))),
    ...(state.list?.prs ?? []).map(pr => ({ kind: 'pr' as const, pr: pr.id })),
  ];
  const shown = state.shown;
  const index = shown === null ? -1 : all.findIndex(s => sameShown(s, shown));
  if (index < 0) {
    return {};
  }
  const prev = all[index - 1];
  const next = all[index + 1];
  return { ...prev !== undefined ? { prev } : {}, ...next !== undefined ? { next } : {} };
}

/** The subjects before and after one of the same kind: a phone steps through the PRs, or through the outputs, never from one into the other. */
export function siblings(state: ReviewState, shown: ReviewShown): { readonly prev?: ReviewShown; readonly next?: ReviewShown } {
  const { prev, next } = neighbours({ ...state, shown });
  return { ...prev?.kind === shown.kind ? { prev } : {}, ...next?.kind === shown.kind ? { next } : {} };
}

/**
 * The subject a phone's route names, resolved against the lists (a bare `<repo>` is its first PR, a
 * step without an output its first one), without {@link resolveShown}'s fallback to another subject:
 * `loading` until its list is in, `missing` when the list doesn't have it (r49).
 */
export function askedSubject(state: Pick<ReviewState, 'list' | 'listError' | 'steps' | 'stepsError'>, asked: ReviewShown): ReviewShown | 'loading' | 'missing' {
  if (asked.kind === 'pr' ? state.list === null && state.listError === null : state.steps === null && state.stepsError === null) {
    return 'loading';
  }
  const found = resolveShown(state, asked);
  if (asked.kind === 'pr') {
    const pr = found?.kind === 'pr' ? state.list?.prs.find(candidate => candidate.id === found.pr) : undefined;
    return found !== null && pr !== undefined && (pr.id === asked.pr || pr.repo === asked.pr) ? found : 'missing';
  }
  return found?.kind === 'step' && found.path === asked.path ? found : 'missing';
}

/** The picker's groups: one per repo, in the run's repo order, its PRs in stack order. */
export function prGroups(review: RunReview): readonly { readonly repo: string; readonly prs: readonly PrSummary[] }[] {
  const groups: { repo: string; prs: PrSummary[] }[] = [];
  for (const pr of review.prs) {
    const group = groups.find(g => g.repo === pr.repo);
    if (group === undefined) {
      groups.push({ repo: pr.repo, prs: [pr] });
    } else {
      group.prs.push(pr);
    }
  }
  return groups;
}

export const POLL_INDEXING_MS = 2000;
export const POLL_RUNNING_MS = 5000;

/** When to ask the server again: fast while checks index, slower while the run still commits, never once both are settled. */
export function nextPollMs(state: ReviewState): number | null {
  const prs = state.list?.prs ?? [];
  if (prs.some(pr => pr.checks.status === 'indexing')) {
    return POLL_INDEXING_MS;
  }
  return state.list?.partial === true ? POLL_RUNNING_MS : null;
}
