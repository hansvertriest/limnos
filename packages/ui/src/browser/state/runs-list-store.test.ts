import { signal } from '@preact/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunListFrame, RunSummary, RunView } from '../../contract/ui-api-contract';
import { LIVE_REFRESH_MS, RunsListStore } from './run-view-store';

function summary(id: string, overrides: Partial<RunSummary> = {}): RunSummary {
  return { id, pipeline: 'demo', status: 'failed', hasExtraContext: false, startedAt: '2026-12-25T08:00:00.000Z', costUsd: 0, stepWarnings: 0, ...overrides };
}

/** A store fed by hand, with a `getRun` whose answers the test settles. */
function setUp({ watched = false } = {}) {
  let push: (frame: RunListFrame) => void = () => undefined;
  const reads: { readonly id: string; readonly resolve: (view: RunView) => void; readonly reject: (error: Error) => void }[] = [];
  const getRun = vi.fn((id: string) => new Promise<RunView>((resolve, reject) => {
    reads.push({ id, resolve, reject });
  }));
  const online = signal(true);
  const page = { shown: true, show: (): void => undefined };
  const store = new RunsListStore({
    online,
    getRun,
    streamRuns: onFrame => {
      push = onFrame;
      return () => undefined;
    },
  }, {
    visible: () => page.shown,
    onVisible: callback => {
      page.show = () => {
        page.shown = true;
        callback();
      };
      return () => {
        page.show = () => undefined;
      };
    },
  });
  store.start();
  const leave = watched ? store.watchLive() : undefined;
  return { store, leave, online, page, getRun, reads, list: (...runs: RunSummary[]) => push({ type: 'runs', runs }) };
}

const view = (id: string): RunView => ({ run: { id }, nodes: [] }) as unknown as RunView;
const settled = (): Promise<void> => new Promise(done => setTimeout(done, 0));

describe('run-view-store: details of paused and failed runs', () => {
  it('reads a failed run once and keeps it across list frames', async () => {
    const { store, getRun, reads, list } = setUp();
    list(summary('a'), summary('b'));
    store.needDetail('a');
    store.needDetail('a');
    expect(getRun).toHaveBeenCalledTimes(1);
    reads[0]?.resolve(view('a'));
    await settled();
    list(summary('a'), summary('b'), summary('c', { status: 'succeeded' }));
    store.needDetail('a');
    expect(getRun).toHaveBeenCalledTimes(1);
    expect(Object.keys(store.details.value)).toEqual(['a']);
  });

  it('asks nothing for a run that is not paused or failed, or not in the list', () => {
    const { store, getRun, list } = setUp();
    list(summary('ok', { status: 'succeeded' }));
    store.needDetail('ok');
    store.needDetail('gone');
    expect(getRun).not.toHaveBeenCalled();
  });

  it('reads again only on the next needDetail after a failed read', async () => {
    const { store, getRun, reads, list } = setUp();
    list(summary('a'));
    store.needDetail('a');
    reads[0]?.reject(new Error('offline'));
    await settled();
    expect(store.details.value).toEqual({});
    expect(getRun).toHaveBeenCalledTimes(1);
    store.needDetail('a');
    expect(getRun).toHaveBeenCalledTimes(2);
  });

  it('drops a detail when the run runs again or pauses elsewhere, an answer still on its way included', async () => {
    const { store, reads, list } = setUp();
    list(summary('a', { status: 'paused', pausedBefore: 'build' }));
    store.needDetail('a');
    reads[0]?.resolve(view('a'));
    await settled();
    expect(store.details.value['a']).toBeDefined();
    list(summary('a', { status: 'paused', pausedBefore: 'report' }));
    expect(store.details.value).toEqual({});
    store.needDetail('a');
    list(summary('a', { status: 'running' }));
    reads[1]?.resolve(view('a'));
    await settled();
    expect(store.details.value).toEqual({});
  });
});

describe('run-view-store: live cards', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const running = (id: string): RunSummary => summary(id, { status: 'running' });
  const at = (id: string, step: string): RunView => ({ run: { id }, nodes: [{ path: step }] }) as unknown as RunView;
  const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

  it('reads the running runs again every 5 seconds, while there are any', async () => {
    const { store, getRun, reads, list } = setUp({ watched: true });
    list(running('a'), summary('b'));
    expect(getRun.mock.calls).toEqual([['a']]);
    reads[0]?.resolve(at('a', 'one'));
    await flush();
    expect(store.live.value['a']?.nodes[0]?.path).toBe('one');
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS - 1);
    expect(getRun).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    reads[1]?.resolve(at('a', 'two'));
    await flush();
    expect(store.live.value['a']?.nodes[0]?.path).toBe('two');
    list(summary('a', { status: 'succeeded' }));
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3);
    expect(getRun).toHaveBeenCalledTimes(2);
    expect(store.live.value).toEqual({});
  });

  it('never reads twice at a time: what is asked meanwhile is read after, so the newest answer stays', async () => {
    const { store, getRun, reads, list } = setUp({ watched: true });
    list(running('a'));
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3);
    list(running('a'));
    list(running('a'));
    expect(getRun).toHaveBeenCalledTimes(1);
    reads[0]?.resolve(at('a', 'old'));
    await flush();
    expect(getRun).toHaveBeenCalledTimes(2);
    reads[1]?.resolve(at('a', 'new'));
    await flush();
    expect(getRun).toHaveBeenCalledTimes(2);
    expect(store.live.value['a']?.nodes[0]?.path).toBe('new');
  });

  it('waits while the page is hidden or the server is offline, and reads at once when the page shows again', async () => {
    const { getRun, reads, list, page, online } = setUp({ watched: true });
    list(running('a'));
    reads[0]?.resolve(at('a', 'one'));
    await flush();
    page.shown = false;
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3);
    expect(getRun).toHaveBeenCalledTimes(1);
    page.show();
    expect(getRun).toHaveBeenCalledTimes(2);
    reads[1]?.resolve(at('a', 'two'));
    await flush();
    online.value = false;
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3);
    expect(getRun).toHaveBeenCalledTimes(2);
    online.value = true;
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS);
    expect(getRun).toHaveBeenCalledTimes(3);
  });

  it('keeps the last view of a run whose read fails', async () => {
    const { store, reads, list } = setUp({ watched: true });
    list(running('a'));
    reads[0]?.resolve(at('a', 'one'));
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS);
    reads[1]?.reject(new Error('offline'));
    await flush();
    expect(store.live.value['a']?.nodes[0]?.path).toBe('one');
  });

  it('stops with the store, an answer still on its way included', async () => {
    const { store, getRun, reads, list, page } = setUp({ watched: true });
    list(running('a'));
    store.stop();
    reads[0]?.resolve(at('a', 'one'));
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3);
    page.show();
    expect(getRun).toHaveBeenCalledTimes(1);
    expect(store.live.value).toEqual({});
  });

  it('reads anew after a restart, once the read from before the stop is over', async () => {
    const { store, getRun, reads, list } = setUp({ watched: true });
    list(running('a'));
    store.stop();
    store.start();
    list(running('a'));
    expect(getRun).toHaveBeenCalledTimes(1);
    reads[0]?.resolve(at('a', 'old'));
    await flush();
    expect(store.live.value).toEqual({});
    reads[1]?.resolve(at('a', 'new'));
    await flush();
    expect(store.live.value['a']?.nodes[0]?.path).toBe('new');
  });

  it('reads nothing while no screen shows the cards, and at once when one opens', async () => {
    const { store, getRun, reads, list, page } = setUp();
    list(running('a'));
    page.show();
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3);
    expect(getRun).not.toHaveBeenCalled();
    const leaveForge = store.watchLive();
    expect(getRun).toHaveBeenCalledTimes(1);
    reads[0]?.resolve(at('a', 'one'));
    await flush();
    expect(store.live.value['a']?.nodes[0]?.path).toBe('one');
    // From the Forge to Runs: one screen closes, the next opens.
    leaveForge();
    const leaveRuns = store.watchLive();
    expect(getRun).toHaveBeenCalledTimes(2);
    reads[1]?.resolve(at('a', 'two'));
    await flush();
    leaveRuns();
    list(running('a'));
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3);
    expect(getRun).toHaveBeenCalledTimes(2);
  });

  it('polls no more when the screen closes while a read is on its way', async () => {
    const { leave, getRun, reads, list } = setUp({ watched: true });
    list(running('a'));
    list(running('a'));
    leave?.();
    reads[0]?.resolve(at('a', 'one'));
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3);
    expect(getRun).toHaveBeenCalledTimes(1);
  });
});
