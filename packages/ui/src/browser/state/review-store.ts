/**
 * @mechanic review-store
 * @responsibility Hold one run's review in the browser: its PRs and the PR shown, the one the Review Buddy and dyffle's frame follow.
 * @hides A reducer behind a small reactive store (Preact signals). Hides loading the PR list, polling it while checks index or the run still commits (there is no push channel for the list), and resolving the PR asked for (a bare `<repo>` finds the repo's first PR, an unknown one falls back to the first PR with changes).
 * @interface open(runId, pr?) → the `state` signal; select(pr?); reload(); close().
 * @dependsOn ui-api-client, ui-api-contract, review-state
 * @rejected The review screen loading and polling with useResource: the buddy and the run header read the same PR list.
 * @rejected Loading each PR's review data in the browser: dyffle's own pages in the frame show the PR, so the browser needs only the list.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { ApiFailure } from '../api/ui-api-client';
import type { UiApiClient } from '../api/ui-api-client';
import { ReviewReducer, nextPollMs } from './review-reducer';
import type { ReviewAction } from './review-reducer';
import type { ReviewState } from './review-state';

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
  private poll: unknown;
  private generation = 0;

  constructor(
    private readonly api: Pick<UiApiClient, 'getReview'>,
    private readonly timer: PollTimer = browserTimer,
  ) {}

  public get state(): ReadonlySignal<ReviewState | null> {
    return this.current;
  }

  /** Opens a run's review (a no-op when it is already open), showing the PR the URL names. */
  public open(runId: string, pr?: string): void {
    if (this.current.value?.runId === runId) {
      return;
    }
    this.close();
    this.current.value = this.reducer.initial(runId, pr);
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

  /** Loads the list again (the Retry of an error). */
  public reload(): void {
    const state = this.current.value;
    if (state === null) {
      return;
    }
    this.close();
    this.open(state.runId, state.pr ?? undefined);
  }

  /** Shows a PR; undefined for the default one. */
  public select(pr: string | undefined): void {
    this.dispatch({ type: 'select', pr });
  }

  private dispatch(action: ReviewAction): void {
    const state = this.current.value;
    if (state !== null) {
      this.current.value = this.reducer.reduce(state, action);
    }
  }

  /** The PR list, then the next poll. */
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
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }
      this.dispatch({ type: 'list-failed', message: error instanceof Error ? error.message : String(error), missing: error instanceof ApiFailure && error.status === 404 });
    }
    const state = this.current.value;
    const delay = state === null || state.listError !== null ? null : nextPollMs(state);
    if (delay !== null) {
      this.poll = this.timer.set(() => void this.refresh(generation), delay);
    }
  }
}
