import { effect, signal } from '@preact/signals';
import { describe, expect, it } from 'vitest';
import type { RunReview, RunStreamFrame, RunView, StepReviewList } from '../../contract/ui-api-contract';
import { ReviewStore } from './review-store';
import type { PollTimer } from './review-store';
import { runReview, stepList, stepNode, summary } from './review-fixtures.test-support';

class ManualTimer implements PollTimer {
  public pending: (() => void) | undefined;
  public delays: number[] = [];

  public set(callback: () => void, ms: number): unknown {
    this.pending = callback;
    this.delays.push(ms);
    return 1;
  }

  public clear(): void {
    this.pending = undefined;
  }

  public fire(): void {
    const callback = this.pending;
    this.pending = undefined;
    callback?.();
  }
}

/** A fake server whose answers the test changes between polls; `send` plays a frame of the run's stream. */
class FakeApi {
  public list: RunReview = runReview();
  public steps: StepReviewList = stepList();
  public calls = 0;
  public stepCalls = 0;
  public streams = 0;
  private onFrame: ((frame: RunStreamFrame) => void) | undefined;

  public getReview(): Promise<RunReview> {
    this.calls += 1;
    return Promise.resolve(this.list);
  }

  public getSteps(): Promise<StepReviewList> {
    this.stepCalls += 1;
    return Promise.resolve(this.steps);
  }

  public streamRun(_runId: string, onFrame: (frame: RunStreamFrame) => void): () => void {
    this.streams += 1;
    this.onFrame = onFrame;
    return () => {
      this.onFrame = undefined;
    };
  }

  public send(frame: RunStreamFrame): void {
    this.onFrame?.(frame);
  }

  public get following(): boolean {
    return this.onFrame !== undefined;
  }
}

const event = (type: string): RunStreamFrame => ({ type: 'event', event: { type, runId: 'r', seq: 1, at: '', path: 'scope' } as never });
const snapshot = (owned: boolean): RunStreamFrame => ({ type: 'snapshot', seq: 1, view: { owned } as RunView });

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe('review-store', () => {
  it('polls the PR list while indexing, and stops once the checks are in', async () => {
    const api = new FakeApi();
    const timer = new ManualTimer();
    api.list = runReview([summary({ checks: { status: 'indexing', progress: { phase: 'base', done: 1, total: 9 } }, counts: undefined })]);
    const store = new ReviewStore(api, timer);
    store.open('r');
    await settle();
    expect(timer.delays).toEqual([2000]);

    api.list = runReview([summary({ checks: { status: 'indexing', progress: { phase: 'base', done: 5, total: 9 } }, counts: undefined })]);
    timer.fire();
    await settle();
    expect(store.state.value?.list?.prs[0]?.checks.progress?.done).toBe(5);

    api.list = runReview([summary()]);
    timer.fire();
    await settle();
    expect(api.calls).toBe(3);
    expect(timer.pending).toBeUndefined();
    store.close();
  });

  it('shows the PR picked, and keeps it through a reload', async () => {
    const api = new FakeApi();
    api.list = runReview([summary(), summary({ id: 'frontend:1', repo: 'frontend' }), summary({ id: 'frontend:2', repo: 'frontend' })]);
    const store = new ReviewStore(api, new ManualTimer());
    store.open('r');
    await settle();
    expect(store.state.value?.shown).toEqual({ kind: 'pr', pr: 'backend' });
    store.select('frontend:2');
    expect(store.state.value?.shown).toEqual({ kind: 'pr', pr: 'frontend:2' });
    store.reload();
    await settle();
    expect(store.state.value?.shown).toEqual({ kind: 'pr', pr: 'frontend:2' });
    expect(api.calls).toBe(2);
  });

  it('takes a fix count from an effect without tracking its own state (no cycle)', async () => {
    const api = new FakeApi();
    const store = new ReviewStore(api, new ManualTimer());
    store.open('r');
    await settle();
    const count = signal(3);
    const stop = effect(() => store.applyStepFixes('r', 'scope', count.value));
    const fixesOf = (path: string): number | undefined => store.state.value?.steps?.entries.flatMap(e => e.type === 'node' ? [e] : e.slices.flatMap(s => s.nodes)).find(n => n.path === path)?.fixes;
    expect(fixesOf('scope')).toBe(3);
    count.value = 5;
    expect(fixesOf('scope')).toBe(5);
    stop();
  });

  it('loads the steps with the PRs, and shows a step output by its subject key', async () => {
    const api = new FakeApi();
    const store = new ReviewStore(api, new ManualTimer());
    store.open('r', '~steps/build/01-a/implement', 'summary');
    await settle();
    expect(api.stepCalls).toBe(1);
    expect(store.state.value?.steps?.entries).toHaveLength(2);
    expect(store.state.value?.shown).toEqual({ kind: 'step', path: 'build/01-a/implement', output: 'summary' });
    store.select('~steps/scope');
    expect(store.state.value?.shown).toEqual({ kind: 'step', path: 'scope', output: 'scope.md' });
    store.select('backend');
    expect(store.state.value?.shown).toEqual({ kind: 'pr', pr: 'backend' });
  });

  it('reloads the steps when a node finishes, is reused or fails, coalescing a burst, and not on other events', async () => {
    const api = new FakeApi();
    const store = new ReviewStore(api, new ManualTimer());
    store.open('r');
    await settle();
    expect(api.stepCalls).toBe(1);
    api.send(event('Log'));
    await settle();
    expect(api.stepCalls).toBe(1);
    api.steps = stepList({ entries: [...stepList().entries, stepNode('report')] });
    api.send(event('StepFinished'));
    await settle();
    expect(api.stepCalls).toBe(2);
    expect(store.state.value?.steps?.entries).toHaveLength(3);
    api.send(event('StepReused'));
    api.send(event('StepFailed'));
    api.send(event('StepFinished'));
    await settle();
    expect(api.stepCalls).toBe(4);
    store.close();
    expect(api.following).toBe(false);
  });

  it("reloads the steps on a later snapshot of a run this server doesn't own, not on the first or an owned one", async () => {
    const api = new FakeApi();
    const store = new ReviewStore(api, new ManualTimer());
    store.open('r');
    await settle();
    api.send(snapshot(false));
    api.send(snapshot(true));
    await settle();
    expect(api.stepCalls).toBe(1);
    api.send(snapshot(false));
    await settle();
    expect(api.stepCalls).toBe(2);
  });
});
