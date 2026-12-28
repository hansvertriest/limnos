/**
 * @entity review-state
 * @holds The browser's state of one run's review: the run's PR summaries, each opened PR's review (loading, ready or failed), the selection (repo, file, symbol and the pinned diff line), the change list's grouping, the pane (changes or checks), and the viewed marks per repo (file path → the diff fingerprint it was viewed at).
 * @invariant Changed only by review-store's reducer.
 * @invariant A selected symbol belongs to the selected file, and a pinned line to the selected repo and file.
 * @dependsOn ui-api-contract
 */
import type { PrReview, ReviewDiffLine, RunReview } from '../../contract/ui-api-contract';
import type { Grouping } from '../presentation/review-presentation';

export type PrLoad =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly review: PrReview }
  | { readonly kind: 'error'; readonly message: string };

/** A diff line the user clicked: the context the Review Buddy gets with a question. */
export interface PinnedLine {
  readonly repo: string;
  readonly file: string;
  /** The symbol whose slice of the diff it was clicked in, if any. */
  readonly symbol?: string;
  /** `n` for an added or unchanged line (head side), `o` for a removed one (base side). */
  readonly side: 'o' | 'n';
  readonly line: number;
  readonly t: ReviewDiffLine['t'];
  readonly text: string;
  /** The steps (storage paths) that made the hunk it is in. */
  readonly steps: readonly string[];
}

export interface ReviewSelection {
  /** The PR (repo) shown; null until the run's PRs are known. */
  readonly repo: string | null;
  readonly file: string | null;
  /** A dyffle node id, `<file>#<name>`. */
  readonly symbol: string | null;
  readonly line: PinnedLine | null;
}

export interface ReviewState {
  readonly runId: string;
  readonly list: RunReview | null;
  /** Why the PR list didn't load; `missing` for a run that doesn't exist. */
  readonly listError: { readonly message: string; readonly missing: boolean } | null;
  /** By repo. */
  readonly prs: Readonly<Record<string, PrLoad>>;
  readonly selection: ReviewSelection;
  readonly grouping: Grouping;
  readonly pane: 'changes' | 'checks';
  /** By repo, then file path: the fingerprint of the diff the file was viewed at. */
  readonly viewed: Readonly<Record<string, Readonly<Record<string, string>>>>;
}
