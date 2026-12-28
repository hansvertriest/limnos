/**
 * @entity review-state
 * @holds The browser's state of one run's review: the run's PR summaries (or why they didn't load) and the PR shown, by its id.
 * @invariant Changed only by review-store's reducer.
 * @invariant Once the PR list is in, the PR shown is one of its PRs (null only for a run without PRs).
 * @dependsOn ui-api-contract
 */
import type { RunReview } from '../../contract/ui-api-contract';

export interface ReviewState {
  readonly runId: string;
  readonly list: RunReview | null;
  /** Why the PR list didn't load; `missing` for a run that doesn't exist. */
  readonly listError: { readonly message: string; readonly missing: boolean } | null;
  /** The id of the PR shown (`<repo>` or `<repo>:<n>`); before the list is in, the one the URL asked for. */
  readonly pr: string | null;
}
