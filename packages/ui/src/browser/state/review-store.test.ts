import { describe, expect, it } from 'vitest';
import type { RunReview } from '../../contract/ui-api-contract';
import { ReviewStore } from './review-store';
import type { PollTimer } from './review-store';
import { runReview, summary } from './review-fixtures.test-support';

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

/** A fake server whose answers the test changes between polls. */
class FakeApi {
  public list: RunReview = runReview();
  public calls = 0;

  public getReview(): Promise<RunReview> {
    this.calls += 1;
    return Promise.resolve(this.list);
  }
}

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
    expect(store.state.value?.pr).toBe('backend');
    store.select('frontend:2');
    expect(store.state.value?.pr).toBe('frontend:2');
    store.reload();
    await settle();
    expect(store.state.value?.pr).toBe('frontend:2');
    expect(api.calls).toBe(2);
  });
});
