import { effect, signal } from '@preact/signals';
import { describe, expect, it } from 'vitest';
import type { ReviewBase, RunReview, RunStreamFrame, RunView, StepReviewList } from '../../contract/ui-api-contract';
import { ApiFailure } from '../api/ui-api-client';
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
  public bases: (ReviewBase | undefined)[] = [];
  /** Bases the run doesn't offer: asking for one fails with 422. */
  public unoffered = new Set<ReviewBase>();
  /** The server is out of reach. */
  public down = false;
  public stepCalls = 0;
  public streams = 0;
  private onFrame: ((frame: RunStreamFrame) => void) | undefined;

  public getReview(_runId: string, base?: ReviewBase): Promise<RunReview> {
    this.calls += 1;
    this.bases.push(base);
    if (this.down) {
      return Promise.reject(new Error('offline'));
    }
    if (base !== undefined && this.unoffered.has(base)) {
      return Promise.reject(new ApiFailure(422, `run r doesn't offer the ${base} base`));
    }
    const shown = base ?? this.list.base.default;
    return Promise.resolve({ ...this.list, base: { ...this.list.base, shown }, prs: this.list.prs.map(pr => ({ ...pr, resolvedBase: { ...pr.resolvedBase, asked: shown, used: shown } })) });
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

  it('asks again after a failed poll without dropping what is shown, and polls on', async () => {
    const api = new FakeApi();
    api.list = runReview([summary({ checks: { status: 'indexing' } })]);
    const timer = new ManualTimer();
    const store = new ReviewStore(api, timer);
    store.open('r');
    await settle();
    api.down = true;
    timer.fire();
    await settle();
    expect(store.state.value?.listError?.message).toBe('offline');
    expect(store.state.value?.list).not.toBeNull();
    expect(timer.pending).toBeUndefined();

    api.down = false;
    store.update();
    expect(store.state.value?.list).not.toBeNull();
    await settle();
    expect(store.state.value?.listError).toBeNull();
    expect(timer.pending).toBeDefined();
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

  describe('review base', () => {
    const offered = (): RunReview => runReview([summary()], { base: { offered: true, default: 'parent', parent: { id: 'p', mode: 'patch' }, shown: 'parent' } });

    it('asks for no base by default and shows the one the server answered', async () => {
      const api = new FakeApi();
      api.list = offered();
      const store = new ReviewStore(api, new ManualTimer());
      store.open('r');
      await settle();
      expect(api.bases).toEqual([undefined]);
      expect(store.state.value?.base).toBeNull();
      expect(store.state.value?.list?.base.shown).toBe('parent');
    });

    it('setBase loads the PR list again for the new base, keeping the subject shown, and polls with it', async () => {
      const api = new FakeApi();
      api.list = offered();
      const timer = new ManualTimer();
      const store = new ReviewStore(api, timer);
      store.open('r', 'backend');
      await settle();
      store.setBase('run');
      await settle();
      expect(api.bases).toEqual([undefined, 'run']);
      expect(store.state.value).toMatchObject({ base: 'run', shown: { kind: 'pr', pr: 'backend' } });
      expect(store.state.value?.list?.base.shown).toBe('run');
      expect(store.state.value?.list?.prs[0]?.resolvedBase.asked).toBe('run');
      store.setBase('run');
      await settle();
      expect(api.calls).toBe(2);
      // Opening the same run with another base (the URL changed) switches too.
      store.open('r', 'backend', undefined, 'parent');
      await settle();
      expect(api.bases.at(-1)).toBe('parent');
    });

    it('falls back to the run\'s default when the base asked for isn\'t offered (422), e.g. a stale link', async () => {
      const api = new FakeApi();
      api.unoffered.add('parent');
      const store = new ReviewStore(api, new ManualTimer());
      store.open('r', undefined, undefined, 'parent');
      await settle();
      await settle();
      expect(api.bases).toEqual(['parent', undefined]);
      expect(store.state.value?.base).toBeNull();
      expect(store.state.value?.listError).toBeNull();
      expect(store.state.value?.list?.base.shown).toBe('run');
    });

    it('drops the answer of a base switched away from', async () => {
      const api = new FakeApi();
      api.list = offered();
      const store = new ReviewStore(api, new ManualTimer());
      store.open('r');
      store.setBase('run');
      await settle();
      expect(store.state.value?.list?.base.shown).toBe('run');
    });
  });
});
