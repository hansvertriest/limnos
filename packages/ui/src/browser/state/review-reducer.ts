/**
 * The pure half of review-store: one reducer from loaded reviews and the user's picks to
 * review-state, plus what the store derives from it (the buddy's context, when to poll). No I/O.
 * @mechanic review-store
 */
import type { PrReview, PrSummary, ReviewFile, ReviewSymbol, RunReview } from '../../contract/ui-api-contract';
import { fileFingerprint } from '../presentation/review-presentation';
import type { Grouping } from '../presentation/review-presentation';
import type { PinnedLine, PrLoad, ReviewSelection, ReviewState } from './review-state';

export type ReviewAction =
  | { readonly type: 'list'; readonly review: RunReview }
  | { readonly type: 'list-failed'; readonly message: string; readonly missing: boolean }
  | { readonly type: 'pr-loading'; readonly repo: string }
  | { readonly type: 'pr'; readonly repo: string; readonly review: PrReview }
  | { readonly type: 'pr-failed'; readonly repo: string; readonly message: string }
  /** The URL or a click picked a repo, file or symbol; what is left out stays when it still fits. */
  | { readonly type: 'select'; readonly repo?: string | null; readonly file?: string | null; readonly symbol?: string | null }
  | { readonly type: 'pin'; readonly line: PinnedLine | null }
  | { readonly type: 'group'; readonly grouping: Grouping }
  | { readonly type: 'pane'; readonly pane: ReviewState['pane'] }
  /** Marks a file viewed (at its current diff) or not. */
  | { readonly type: 'viewed'; readonly repo: string; readonly file: ReviewFile; readonly on: boolean }
  | { readonly type: 'viewed-loaded'; readonly repo: string; readonly marks: Readonly<Record<string, string>> };

/** What the Review Buddy reads: the run, the PR and what the user has selected in it, resolved. */
export interface ReviewContext {
  readonly runId: string;
  readonly repo: string | null;
  readonly summary?: PrSummary;
  readonly file?: ReviewFile;
  readonly symbol?: ReviewSymbol;
  readonly line: PinnedLine | null;
  /** User-form labels of the steps that made the selection (symbol, else file), in run order. */
  readonly steps: readonly string[];
}

/** Folds loads and picks into review-state (a Reducer: state in, new state out). */
export class ReviewReducer {
  public initial(runId: string, selection: { readonly repo?: string; readonly file?: string; readonly sym?: string } = {}): ReviewState {
    const base: ReviewState = {
      runId,
      list: null,
      listError: null,
      prs: {},
      selection: { repo: null, file: null, symbol: null, line: null },
      grouping: 'file',
      pane: 'changes',
      viewed: {},
    };
    return this.reduce(base, { type: 'select', repo: selection.repo ?? null, file: selection.file ?? null, symbol: selection.sym ?? null });
  }

  public reduce(state: ReviewState, action: ReviewAction): ReviewState {
    switch (action.type) {
      case 'list':
        return this.list(state, action.review);
      case 'list-failed':
        return { ...state, listError: { message: action.message, missing: action.missing } };
      case 'pr-loading':
        return state.prs[action.repo]?.kind === 'ready' ? state : this.withPr(state, action.repo, { kind: 'loading' });
      case 'pr':
        return this.withPr(state, action.repo, { kind: 'ready', review: action.review });
      case 'pr-failed':
        // A failed refresh keeps the review already shown.
        return state.prs[action.repo]?.kind === 'ready' ? state : this.withPr(state, action.repo, { kind: 'error', message: action.message });
      case 'select':
        return { ...state, selection: this.select(state.selection, action) };
      case 'pin':
        return { ...state, selection: { ...state.selection, line: action.line } };
      case 'group':
        return { ...state, grouping: action.grouping };
      case 'pane':
        return { ...state, pane: action.pane };
      case 'viewed':
        return this.viewed(state, action.repo, action.file, action.on);
      case 'viewed-loaded':
        return { ...state, viewed: { ...state.viewed, [action.repo]: action.marks } };
    }
  }

  private list(state: ReviewState, review: RunReview): ReviewState {
    const repos = review.prs.map(pr => pr.repo);
    const current = state.selection.repo;
    if (current !== null && repos.includes(current)) {
      return { ...state, list: review, listError: null };
    }
    // No repo picked, or one the run doesn't have: the first PR with changes, else the first.
    const repo = review.prs.find(pr => pr.files > 0)?.repo ?? repos[0] ?? null;
    // A file or symbol the URL named without a repo stays; one under an unknown repo doesn't.
    const selection = current === null ? { ...state.selection, repo } : { repo, file: null, symbol: null, line: null };
    return { ...state, list: review, listError: null, selection };
  }

  private withPr(state: ReviewState, repo: string, load: PrLoad): ReviewState {
    return { ...state, prs: { ...state.prs, [repo]: load } };
  }

  private select(current: ReviewSelection, action: Extract<ReviewAction, { type: 'select' }>): ReviewSelection {
    const repo = action.repo !== undefined ? action.repo : current.repo;
    const repoChanged = repo !== current.repo;
    let symbol = action.symbol !== undefined ? action.symbol : repoChanged ? null : current.symbol;
    let file = action.file !== undefined ? action.file : repoChanged ? null : current.file;
    if (symbol !== null && (action.file === undefined || action.file === null)) {
      file = fileOfSymbol(symbol);
    }
    if (symbol !== null && file !== fileOfSymbol(symbol)) {
      symbol = null;
    }
    const line = current.line !== null && current.line.repo === repo && current.line.file === file ? current.line : null;
    return { repo, file, symbol, line };
  }

  private viewed(state: ReviewState, repo: string, file: ReviewFile, on: boolean): ReviewState {
    const marks = { ...state.viewed[repo] ?? {} };
    if (on) {
      marks[file.path] = fileFingerprint(file);
    } else {
      delete marks[file.path];
    }
    return { ...state, viewed: { ...state.viewed, [repo]: marks } };
  }
}

/** The file part of a dyffle node id (`src/a.ts#A.run` → `src/a.ts`). */
export function fileOfSymbol(id: string): string {
  const hash = id.indexOf('#');
  return hash < 0 ? id : id.slice(0, hash);
}

/** A file counts as viewed while its diff is the one it was viewed at. */
export function isViewed(state: ReviewState, repo: string, file: ReviewFile): boolean {
  return state.viewed[repo]?.[file.path] === fileFingerprint(file);
}

/** Viewed and total files of a loaded PR. */
export function viewedCount(state: ReviewState, review: PrReview): { readonly viewed: number; readonly total: number } {
  return { viewed: review.files.filter(file => isViewed(state, review.summary.repo, file)).length, total: review.files.length };
}

/** The selected PR's review, once loaded. */
export function selectedPr(state: ReviewState): PrReview | undefined {
  const repo = state.selection.repo;
  const load = repo === null ? undefined : state.prs[repo];
  return load?.kind === 'ready' ? load.review : undefined;
}

/** The selection resolved against the loaded review: what the Review Buddy is given. */
export function reviewContext(state: ReviewState): ReviewContext {
  const { repo, line } = state.selection;
  const pr = selectedPr(state);
  const summary = pr?.summary ?? state.list?.prs.find(p => p.repo === repo);
  const file = pr?.files.find(f => f.path === state.selection.file);
  const symbol = file?.symbols.find(s => s.id === state.selection.symbol);
  const paths = symbol?.steps ?? file?.steps ?? [];
  return {
    runId: state.runId,
    repo,
    ...summary !== undefined ? { summary } : {},
    ...file !== undefined ? { file } : {},
    ...symbol !== undefined ? { symbol } : {},
    line,
    steps: paths.map(path => pr?.steps.find(step => step.path === path)?.label ?? path),
  };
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

/** A loaded PR review is out of date when the summary names another head or a different checks state. */
export function prIsStale(load: PrLoad | undefined, summary: PrSummary): boolean {
  if (load?.kind !== 'ready') {
    return load === undefined || load.kind === 'error';
  }
  const shown = load.review.summary;
  return shown.headSha !== summary.headSha || shown.checks.status !== summary.checks.status || shown.partial !== summary.partial;
}
