/**
 * @mechanic review-store
 * @responsibility Hold one run's review in the browser: its PRs, the open PR's review, the selection the Review Buddy reads, and the viewed marks.
 * @hides A reducer behind a small reactive store (Preact signals). Hides loading the PR list and each PR on demand, polling while checks index or the run still commits (there is no push channel for reviews) and refetching a PR only when its head or checks state moved, keeping the selection consistent (symbol in file, pinned line in file), and keeping viewed marks in localStorage per run and repo.
 * @interface open(runId, selection) → the `state` signal and the `context` signal (the resolved selection for the buddy); select({repo, file, symbol}), pinLine(line | null), setGrouping, setPane, setViewed(file, on); close(). ReviewMarks.progress(runId) for the runs list badge.
 * @dependsOn ui-api-client, ui-api-contract, review-state, review-presentation
 * @rejected The review screen loading and polling with useResource: the buddy needs the same selection and loaded review outside the screen's components.
 * @rejected Viewed marks on the server: they are one reviewer's reading state, and the user asked for localStorage.
 */
import { computed, signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import type { ReviewFile } from '../../contract/ui-api-contract';
import { ApiFailure } from '../api/ui-api-client';
import type { UiApiClient } from '../api/ui-api-client';
import type { Grouping } from '../presentation/review-presentation';
import { ReviewMarks } from './review-marks';
import { ReviewReducer, nextPollMs, prIsStale, reviewContext, viewedCount } from './review-reducer';
import type { ReviewAction, ReviewContext } from './review-reducer';
import type { PinnedLine, ReviewState } from './review-state';

/** The timer the store polls with; tests pass a manual one. */
export interface PollTimer {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const browserTimer: PollTimer = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** One open run review, folded by {@link ReviewReducer}. */
export class ReviewStore {
  private readonly current = signal<ReviewState | null>(null);
  private readonly reducer = new ReviewReducer();
  private readonly contextState = computed<ReviewContext | null>(() => {
    const state = this.current.value;
    return state === null ? null : reviewContext(state);
  });
  private poll: unknown;
  private generation = 0;

  constructor(
    private readonly api: Pick<UiApiClient, 'getReview' | 'getPrReview'>,
    private readonly marks: ReviewMarks = new ReviewMarks(),
    private readonly timer: PollTimer = browserTimer,
  ) {}

  public get state(): ReadonlySignal<ReviewState | null> {
    return this.current;
  }

  /** The selection resolved against the loaded PR: the run, PR, file, symbol and pinned line. The Review Buddy reads this. */
  public get context(): ReadonlySignal<ReviewContext | null> {
    return this.contextState;
  }

  /** Opens a run's review (a no-op when it is already open), selecting what the URL names. */
  public open(runId: string, selection: { readonly repo?: string; readonly file?: string; readonly sym?: string } = {}): void {
    if (this.current.value?.runId === runId) {
      return;
    }
    this.close();
    this.current.value = this.reducer.initial(runId, selection);
    void this.refresh(this.generation);
  }

  public close(): void {
    this.generation += 1;
    if (this.poll !== undefined) {
      this.timer.clear(this.poll);
      this.poll = undefined;
    }
    this.current.value = null;
  }

  /** Loads everything again (the Retry of an error). */
  public reload(): void {
    const state = this.current.value;
    if (state === null) {
      return;
    }
    this.close();
    const { repo, file, symbol } = state.selection;
    this.open(state.runId, { ...repo !== null ? { repo } : {}, ...file !== null ? { file } : {}, ...symbol !== null ? { sym: symbol } : {} });
  }

  public select(selection: { readonly repo?: string | null; readonly file?: string | null; readonly symbol?: string | null }): void {
    const before = this.current.value?.selection.repo;
    this.dispatch({ type: 'select', ...selection });
    if (this.current.value?.selection.repo !== before) {
      void this.loadSelectedPr(this.generation);
    }
  }

  public pinLine(line: PinnedLine | null): void {
    this.dispatch({ type: 'pin', line });
  }

  public setGrouping(grouping: Grouping): void {
    this.dispatch({ type: 'group', grouping });
  }

  public setPane(pane: ReviewState['pane']): void {
    this.dispatch({ type: 'pane', pane });
  }

  public setViewed(repo: string, file: ReviewFile, on: boolean): void {
    this.dispatch({ type: 'viewed', repo, file, on });
    const state = this.current.value;
    if (state !== null) {
      this.marks.write(state.runId, repo, state.viewed[repo] ?? {});
      this.recordProgress(repo);
    }
  }

  private dispatch(action: ReviewAction): void {
    const state = this.current.value;
    if (state !== null) {
      this.current.value = this.reducer.reduce(state, action);
    }
  }

  /** The PR list, then the selected PR when it is new or moved, then the next poll. */
  private async refresh(generation: number): Promise<void> {
    const runId = this.current.value?.runId;
    if (runId === undefined) {
      return;
    }
    try {
      const review = await this.api.getReview(runId);
      if (generation !== this.generation) {
        return;
      }
      this.dispatch({ type: 'list', review });
      await this.loadSelectedPr(generation);
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }
      this.dispatch({ type: 'list-failed', message: messageOf(error), missing: error instanceof ApiFailure && error.status === 404 });
    }
    if (generation !== this.generation) {
      return;
    }
    const state = this.current.value;
    const delay = state === null ? null : state.listError !== null ? null : nextPollMs(state);
    if (delay !== null) {
      this.poll = this.timer.set(() => void this.refresh(generation), delay);
    }
  }

  private async loadSelectedPr(generation: number): Promise<void> {
    const state = this.current.value;
    const repo = state?.selection.repo;
    const summary = state?.list?.prs.find(pr => pr.repo === repo);
    if (state === null || repo === null || repo === undefined || summary === undefined || !prIsStale(state.prs[repo], summary)) {
      return;
    }
    if (state.viewed[repo] === undefined) {
      this.dispatch({ type: 'viewed-loaded', repo, marks: this.marks.read(state.runId, repo) });
    }
    this.dispatch({ type: 'pr-loading', repo });
    try {
      const review = await this.api.getPrReview(state.runId, repo);
      if (generation === this.generation) {
        this.dispatch({ type: 'pr', repo, review });
        this.recordProgress(repo);
      }
    } catch (error) {
      if (generation === this.generation) {
        this.dispatch({ type: 'pr-failed', repo, message: messageOf(error) });
      }
    }
  }

  private recordProgress(repo: string): void {
    const state = this.current.value;
    const load = state?.prs[repo];
    if (state === null || load?.kind !== 'ready' || state.list === null || load.review.files.length === 0) {
      return;
    }
    const repos = state.list.prs.filter(pr => pr.files > 0).length;
    this.marks.recordProgress(state.runId, repos, repo, viewedCount(state, load.review));
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
