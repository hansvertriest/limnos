/**
 * @entity review-state
 * @holds The browser's state of one run's review: the review mode (whole or parent) and whether the run has a parent to compare with, the run's PR summaries in that mode (with their parent comparison and the dropped parent slices in parent mode; or why they didn't load), its step review list (or why it didn't load), and the subject shown (a PR by its id, or a step output by step-path and output name).
 * @invariant Changed only by review-store's reducer.
 * @invariant Once the lists are in, the subject shown is one of their PRs or step outputs (null only for a run with neither).
 * @invariant `mode` is `parent` only while the run is not known to lack a parent.
 * @dependsOn ui-api-contract, review-subject, step-review-list, review-mode, parent-comparison
 */
import type { ReviewMode, RunReview, StepReviewList } from '../../contract/ui-api-contract';

/**
 * What the review shows: a PR by its id (`<repo>` or `<repo>:<n>`), or one output of a step by the
 * node's storage step-path and the output's name (none: the step's first output).
 */
export type ReviewShown =
  | { readonly kind: 'pr'; readonly pr: string }
  | { readonly kind: 'step'; readonly path: string; readonly output?: string };

export interface ReviewState {
  readonly runId: string;
  /** What the PRs are diffed against: the run's base (`whole`) or the parent run's matching heads. */
  readonly mode: ReviewMode;
  /** The run is a rerun, so parent mode can be offered; false until the PR list says so. */
  readonly hasParent: boolean;
  /** The PR list in `mode`; while another mode's list loads, the previous one stays (its `mode` says which). */
  readonly list: RunReview | null;
  /** Why the PR list didn't load; `missing` for a run that doesn't exist. */
  readonly listError: { readonly message: string; readonly missing: boolean } | null;
  /** The Steps group. */
  readonly steps: StepReviewList | null;
  /** Why the step list didn't load. */
  readonly stepsError: string | null;
  /** The subject shown; before the lists are in, the one the URL asked for. */
  readonly shown: ReviewShown | null;
}
