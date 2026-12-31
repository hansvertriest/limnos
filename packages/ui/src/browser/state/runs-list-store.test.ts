import { describe, expect, it, vi } from 'vitest';
import type { RunListFrame, RunSummary, RunView } from '../../contract/ui-api-contract';
import { RunsListStore } from './run-view-store';

function summary(id: string, overrides: Partial<RunSummary> = {}): RunSummary {
  return { id, pipeline: 'demo', status: 'failed', hasExtraContext: false, startedAt: '2026-12-25T08:00:00.000Z', costUsd: 0, stepWarnings: 0, ...overrides };
}

/** A store fed by hand, with a `getRun` whose answers the test settles. */
function setUp() {
  let push: (frame: RunListFrame) => void = () => undefined;
  const reads: { readonly id: string; readonly resolve: (view: RunView) => void; readonly reject: (error: Error) => void }[] = [];
  const getRun = vi.fn((id: string) => new Promise<RunView>((resolve, reject) => {
    reads.push({ id, resolve, reject });
  }));
  const store = new RunsListStore({
    getRun,
    streamRuns: onFrame => {
      push = onFrame;
      return () => undefined;
    },
  });
  store.start();
  return { store, getRun, reads, list: (...runs: RunSummary[]) => push({ type: 'runs', runs }) };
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
