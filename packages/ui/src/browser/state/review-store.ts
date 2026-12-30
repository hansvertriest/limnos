/**
 * @mechanic review-store
 * @responsibility Hold one run's review in the browser: its Steps group and its PRs, and the subject shown (a step's output or a PR), the one the Review Buddy and the content pane follow.
 * @hides A reducer behind a small reactive store (Preact signals). Hides loading the PR list (in the review mode asked for) and the step list, reloading the PR list when the mode changes while keeping the subject shown (the same PR id; a dropped parent slice is listed, never shown; a PR the other mode lacks falls back as below), polling the PR list while checks index or the run still commits, reloading the step list when the run's stream reports a node finished, reused or failed, refusing parent mode for a run without a parent (it opens in whole mode), and resolving the subject asked for (a bare `<repo>` finds the repo's first PR, a step-path with an output name finds that output, an unknown one falls back to the first PR with changes, else the first step output).
 * @interface open(runId, subject?, mode?) → the `state` signal; setMode(mode); select(subject, output?); applyStepReview(review); applyStepFixes(runId, path, count); reload(); close().
 * @dependsOn ui-api-client, ui-api-contract, review-state, review-subject, review-mode
 * @rejected The review screen loading and polling with useResource: the buddy and the run header read the same PR list.
 * @rejected Loading each PR's review data in the browser: dyffle's own pages in the frame show the PR, so the browser needs only the list.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { ApiFailure } from '../api/ui-api-client';
import type { UiApiClient } from '../api/ui-api-client';
import { ReviewReducer, nextPollMs, shownFromUrl, shownToUrl } from './review-reducer';
import type { ReviewAction } from './review-reducer';
import type { OutputReview, ReviewMode, RunStreamFrame } from '../../contract/ui-api-contract';
import type { ReviewState } from './review-state';

/** The engine events after which a node's outputs may have changed. */
const STEP_EVENTS: ReadonlySet<string> = new Set(['StepFinished', 'StepReused', 'StepFailed']);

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
  /** Bumped by a mode change, so a PR list of the mode before (or its poll) is dropped. */
  private listGeneration = 0;
  private unsubscribe: (() => void) | undefined;
  /** The step list is being loaded; `stepsStale`: asked again meanwhile, so load once more after. */
  private stepsLoading = false;
  private stepsStale = false;

  constructor(
    private readonly api: Pick<UiApiClient, 'getReview' | 'getSteps' | 'streamRun'>,
    private readonly timer: PollTimer = browserTimer,
  ) {}

  public get state(): ReadonlySignal<ReviewState | null> {
    return this.current;
  }

  /**
   * Opens a run's review (a no-op when it is already open), showing the subject the URL names: a
   * subject key (a PR's id, or `~steps/<path>`) and, for a step, the output; in the review `mode`
   * (the whole feature by default). Open already, only the mode follows.
   */
  public open(runId: string, subject?: string, output?: string, mode: ReviewMode = 'whole'): void {
    if (this.current.value?.runId === runId) {
      this.setMode(mode);
      return;
    }
    this.close();
    this.current.value = this.reducer.initial(runId, shownFromUrl(subject, output), mode);
    const generation = this.generation;
    void this.refresh(generation, this.listGeneration);
    void this.loadSteps(generation);
    let snapshots = 0;
    this.unsubscribe = this.api.streamRun(runId, frame => {
      snapshots += frame.type === 'snapshot' ? 1 : 0;
      this.onRunFrame(generation, frame, snapshots);
    });
  }

  /**
   * Diffs the PRs against the other baseline: reloads the PR list in that mode, keeping the subject
   * shown. Parent mode on a run known to have no parent is refused.
   */
  public setMode(mode: ReviewMode): void {
    const state = this.current.peek();
    if (state === null || state.mode === mode || (mode === 'parent' && state.list !== null && !state.hasParent)) {
      return;
    }
    this.stopPoll();
    this.listGeneration += 1;
    this.dispatch({ type: 'mode', mode });
    void this.refresh(this.generation, this.listGeneration);
  }

  public close(): void {
    this.generation += 1;
    this.listGeneration += 1;
    this.stopPoll();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.stepsLoading = false;
    this.stepsStale = false;
    this.current.value = null;
  }

  /** Loads the lists again (the Retry of an error), keeping the subject shown. */
  public reload(): void {
    const state = this.current.value;
    if (state === null) {
      return;
    }
    const url = state.shown === null ? undefined : shownToUrl(state.shown);
    this.close();
    this.open(state.runId, url?.subject, url?.output, state.mode);
  }

  /** Shows a subject by its key (a step's: that output, else its first); undefined for the default one. */
  public select(subject: string | undefined, output?: string): void {
    this.dispatch({ type: 'select', shown: shownFromUrl(subject, output) });
  }

  /** A step's review as the server saved it: the picker's viewed ticks and the outputs progress follow at once. */
  public applyStepReview(review: OutputReview): void {
    this.dispatch({ type: 'step-review', review });
  }

  /** A step's buddy fix list changed: that step's fix count in the picker follows, for this run only. */
  public applyStepFixes(runId: string, path: string, count: number): void {
    if (this.current.peek()?.runId === runId) {
      this.dispatch({ type: 'step-fixes', path, count });
    }
  }

  private stopPoll(): void {
    if (this.poll !== undefined) {
      this.timer.clear(this.poll);
      this.poll = undefined;
    }
  }

  private dispatch(action: ReviewAction): void {
    const state = this.current.peek();
    if (state !== null) {
      this.current.value = this.reducer.reduce(state, action);
    }
  }

  /**
   * A node finished, was reused or failed: its outputs may have changed. A later snapshot of a run
   * this server doesn't own is all the news there is of it, so it reloads too.
   */
  private onRunFrame(generation: number, frame: RunStreamFrame, snapshots: number): void {
    if (generation !== this.generation) {
      return;
    }
    const changed = frame.type === 'event'
      ? STEP_EVENTS.has(frame.event.type)
      : frame.type === 'snapshot' && snapshots > 1 && !frame.view.owned;
    if (changed) {
      void this.loadSteps(generation);
    }
  }

  /** The step list; asked again while loading, it loads once more after. */
  private async loadSteps(generation: number): Promise<void> {
    if (this.stepsLoading) {
      this.stepsStale = true;
      return;
    }
    const runId = this.current.value?.runId;
    if (runId === undefined) {
      return;
    }
    this.stepsLoading = true;
    try {
      const steps = await this.api.getSteps(runId);
      if (generation === this.generation) {
        this.dispatch({ type: 'steps', steps });
      }
    } catch (error) {
      if (generation === this.generation) {
        this.dispatch({ type: 'steps-failed', message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (generation !== this.generation) {
      return;
    }
    this.stepsLoading = false;
    if (this.stepsStale) {
      this.stepsStale = false;
      void this.loadSteps(generation);
    }
  }

  /** The PR list in the current mode, then the next poll. */
  private async refresh(generation: number, listGeneration: number): Promise<void> {
    const asked = this.current.value;
    if (asked === null) {
      return;
    }
    const stale = (): boolean => generation !== this.generation || listGeneration !== this.listGeneration;
    try {
      const review = await this.api.getReview(asked.runId, asked.mode);
      if (stale()) {
        return;
      }
      this.dispatch({ type: 'list', review });
    } catch (error) {
      if (stale()) {
        return;
      }
      if (error instanceof ApiFailure && error.code === 'no-parent') {
        // A run without a parent opens in whole mode (r7).
        this.listGeneration += 1;
        this.dispatch({ type: 'mode', mode: 'whole' });
        void this.refresh(generation, this.listGeneration);
        return;
      }
      this.dispatch({ type: 'list-failed', message: error instanceof Error ? error.message : String(error), missing: error instanceof ApiFailure && error.status === 404 });
    }
    const state = this.current.value;
    const delay = state === null || state.listError !== null ? null : nextPollMs(state);
    if (delay !== null) {
      this.poll = this.timer.set(() => void this.refresh(generation, listGeneration), delay);
    }
  }
}
