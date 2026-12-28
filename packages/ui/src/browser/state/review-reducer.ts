/**
 * The pure half of review-store: one reducer from the PR list and the user's pick to review-state,
 * plus what the store and the screen derive from it (the PR shown, its neighbours, the picker's
 * groups, when to poll). No I/O.
 * @mechanic review-store
 */
import type { PrSummary, RunReview } from '../../contract/ui-api-contract';
import type { ReviewState } from './review-state';

export type ReviewAction =
  | { readonly type: 'list'; readonly review: RunReview }
  | { readonly type: 'list-failed'; readonly message: string; readonly missing: boolean }
  /** The URL or a click picked a PR; undefined for the default (the first PR). */
  | { readonly type: 'select'; readonly pr: string | undefined };

/** Folds the PR list and picks into review-state (a Reducer: state in, new state out). */
export class ReviewReducer {
  public initial(runId: string, pr?: string): ReviewState {
    return { runId, list: null, listError: null, pr: pr ?? null };
  }

  public reduce(state: ReviewState, action: ReviewAction): ReviewState {
    switch (action.type) {
      case 'list':
        return { ...state, list: action.review, listError: null, pr: resolvePr(action.review, state.pr) };
      case 'list-failed':
        return { ...state, listError: { message: action.message, missing: action.missing } };
      case 'select':
        return { ...state, pr: state.list === null ? action.pr ?? null : resolvePr(state.list, action.pr ?? null) };
    }
  }
}

/**
 * The PR a wanted id stands for in a list: that PR; for a bare `<repo>` (a repo's first PR before its
 * slice branch existed) the repo's first PR; else the first PR with changes, else the first.
 */
export function resolvePr(review: RunReview, wanted: string | null): string | null {
  const exact = review.prs.find(pr => pr.id === wanted);
  if (exact !== undefined) {
    return exact.id;
  }
  const first = wanted === null ? undefined : review.prs.find(pr => pr.repo === wanted);
  return first?.id ?? review.prs.find(pr => pr.files > 0)?.id ?? review.prs[0]?.id ?? null;
}

/** The PR shown, once the list is in. */
export function selectedPr(state: ReviewState): PrSummary | undefined {
  return state.list?.prs.find(pr => pr.id === state.pr);
}

/** The PRs before and after the one shown, in the list's order (repo by repo, slices in stack order). */
export function neighbours(state: ReviewState): { readonly prev?: PrSummary; readonly next?: PrSummary } {
  const prs = state.list?.prs ?? [];
  const index = prs.findIndex(pr => pr.id === state.pr);
  if (index < 0) {
    return {};
  }
  const prev = prs[index - 1];
  const next = prs[index + 1];
  return { ...prev !== undefined ? { prev } : {}, ...next !== undefined ? { next } : {} };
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
