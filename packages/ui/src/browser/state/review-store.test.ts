import { describe, expect, it } from 'vitest';
import type { PrReview, RunReview } from '../../contract/ui-api-contract';
import { ReviewMarks } from './review-marks';
import type { KeyValueStore } from './review-marks';
import { ReviewStore } from './review-store';
import type { PollTimer } from './review-store';
import { prReview, runReview, summary } from './review-fixtures.test-support';

class MemoryStore implements KeyValueStore {
  public readonly items = new Map<string, string>();

  public getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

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
  public pr: PrReview = prReview();
  public prCalls = 0;

  public getReview(): Promise<RunReview> {
    return Promise.resolve(this.list);
  }

  public getPrReview(): Promise<PrReview> {
    this.prCalls += 1;
    return Promise.resolve(this.pr);
  }
}

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe('review-store', () => {
  it('polls while indexing and refetches the PR only when its checks state moves', async () => {
    const api = new FakeApi();
    const timer = new ManualTimer();
    const indexing = summary({ checks: { status: 'indexing', progress: { phase: 'base', done: 1, total: 9 } }, counts: undefined });
    api.list = runReview([indexing]);
    api.pr = prReview({ summary: indexing });
    const store = new ReviewStore(api, new ReviewMarks(new MemoryStore()), timer);
    store.open('r');
    await settle();
    expect(api.prCalls).toBe(1);
    expect(timer.delays).toEqual([2000]);

    api.list = runReview([summary({ checks: { status: 'indexing', progress: { phase: 'base', done: 5, total: 9 } }, counts: undefined })]);
    timer.fire();
    await settle();
    expect(api.prCalls).toBe(1);
    expect(store.state.value?.list?.prs[0]?.checks.progress?.done).toBe(5);

    api.list = runReview([summary()]);
    api.pr = prReview();
    timer.fire();
    await settle();
    expect(api.prCalls).toBe(2);
    expect(timer.pending).toBeUndefined();
    store.close();
  });

  it('keeps viewed marks in local storage per run and repo, and records progress for the runs list', async () => {
    const storage = new MemoryStore();
    const marks = new ReviewMarks(storage);
    const api = new FakeApi();
    const store = new ReviewStore(api, marks, new ManualTimer());
    store.open('r');
    await settle();
    const target = api.pr.files[0];
    if (target === undefined) {
      throw new Error('fixture');
    }
    store.setViewed('backend', target, true);
    expect(Object.keys(marks.read('r', 'backend'))).toEqual([target.path]);
    expect(marks.progress('r')).toEqual({ repos: 1, files: { backend: { viewed: 1, total: 2 } } });
    store.close();

    const again = new ReviewStore(api, new ReviewMarks(storage), new ManualTimer());
    again.open('r');
    await settle();
    expect(Object.keys(again.state.value?.viewed['backend'] ?? {})).toEqual([target.path]);
  });

  it('exposes the resolved selection as context for the buddy', async () => {
    const api = new FakeApi();
    const store = new ReviewStore(api, new ReviewMarks(new MemoryStore()), new ManualTimer());
    store.open('r', { sym: 'src/orders/orders.service.ts#OrdersService.priceFor' });
    await settle();
    expect(store.context.value?.symbol?.status).toBe('removed');
    store.pinLine({ repo: 'backend', file: 'src/orders/orders.service.ts', side: 'o', line: 5, t: '-', text: 'old', steps: [] });
    expect(store.context.value?.line?.line).toBe(5);
  });

  it('loads another PR when the user switches repos, once', async () => {
    const api = new FakeApi();
    api.list = runReview([summary(), summary({ repo: 'frontend' })]);
    const store = new ReviewStore(api, new ReviewMarks(new MemoryStore()), new ManualTimer());
    store.open('r');
    await settle();
    expect(api.prCalls).toBe(1);
    store.select({ repo: 'frontend', file: null, symbol: null });
    await settle();
    expect(api.prCalls).toBe(2);
    expect(Object.keys(store.state.value?.prs ?? {})).toEqual(['backend', 'frontend']);
    store.select({ repo: 'frontend', file: 'README.md' });
    await settle();
    expect(api.prCalls).toBe(2);
  });
});
