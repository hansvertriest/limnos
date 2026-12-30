import { signal } from '@preact/signals';
import { describe, expect, it } from 'vitest';
import type { RunListFrame, RunStreamFrame } from '@limnos/ui/browser-kit';
import { NotchViewStore } from './notch-view-store';
import type { NotchApi, NotchClock } from './notch-view-store';
import { event, iso, node, NOW, summary, view } from './notch-fixtures.test-support';

/** A fake mux: records the topics followed and lets the test push frames on them. */
class FakeStreams implements NotchApi {
  public readonly online = signal(true);
  public runs: ((frame: RunListFrame) => void) | undefined;
  public readonly topics = new Map<string, (frame: RunStreamFrame) => void>();
  public readonly closed: string[] = [];

  public streamRuns(onFrame: (frame: RunListFrame) => void): () => void {
    this.runs = onFrame;
    return () => {
      this.runs = undefined;
    };
  }

  public streamRun(runId: string, onFrame: (frame: RunStreamFrame) => void): () => void {
    this.topics.set(runId, onFrame);
    return () => {
      this.topics.delete(runId);
      this.closed.push(runId);
    };
  }

  public list(...ids: [string, 'running' | 'paused' | 'succeeded' | 'failed'][]): void {
    this.runs?.({ type: 'runs', runs: ids.map(([id, status], i) => summary(id, { status, startedAt: iso(NOW - (100 - i) * 1000) })) });
  }
}

class FakeClock implements NotchClock {
  public time = NOW;
  public ticks: (() => void)[] = [];
  public now(): number {
    return this.time;
  }

  public every(_ms: number, run: () => void): () => void {
    this.ticks.push(run);
    return () => {
      this.ticks = this.ticks.filter(t => t !== run);
    };
  }

  public advance(ms: number): void {
    this.time += ms;
    this.ticks.forEach(t => t());
  }
}

function setup(): { streams: FakeStreams; clock: FakeClock; store: NotchViewStore } {
  const streams = new FakeStreams();
  const clock = new FakeClock();
  const store = new NotchViewStore(streams, clock);
  store.start();
  return { streams, clock, store };
}

describe('notch-view-store', () => {
  it('follows the run topic of each run in the fire, at most 3, and lets go as runs leave', () => {
    const { streams, store } = setup();
    streams.list(['a', 'running'], ['b', 'running']);
    expect([...streams.topics.keys()].sort()).toEqual(['a', 'b']);
    streams.list(['a', 'running'], ['b', 'running'], ['c', 'running'], ['d', 'running']);
    // Newest first: d, c, b are shown; a drops to +1.
    expect([...streams.topics.keys()].sort()).toEqual(['b', 'c', 'd']);
    expect(streams.closed).toEqual(['a']);
    expect(store.state.value.overflow).toBe(1);
    streams.list(['c', 'running'], ['d', 'succeeded']);
    expect([...streams.topics.keys()]).toEqual(['c']);
    expect(store.following).toEqual(['c']);
  });

  it('keeps the banner of a followed run that ends and follows the 4th run in its place', () => {
    const { streams, clock, store } = setup();
    streams.list(['a', 'running'], ['b', 'running'], ['c', 'running'], ['d', 'running']);
    expect(store.following.toSorted()).toEqual(['b', 'c', 'd']);
    const d = streams.topics.get('d');
    d?.({ type: 'snapshot', seq: 1, view: view('d', [node('pr', 0, { status: 'running' })]) });
    d?.(event('d', clock.time, { type: 'RunFinished', durationMs: 1000, costUsd: 1.2 }));
    d?.({ type: 'end', status: 'succeeded' });
    // d left the fire: its topic is let go (a run-closed is folded) and a takes its place.
    expect(streams.closed).toContain('d');
    expect(store.following.toSorted()).toEqual(['a', 'b', 'c']);
    expect(store.state.value.banner).toMatchObject({ kind: 'forged', run: { id: 'd', costUsd: 1.2 } });
    expect(store.state.value.overflow).toBe(0);
  });

  it('follows a run again when it comes back from +n', () => {
    const { streams, store } = setup();
    streams.list(['a', 'running'], ['b', 'running'], ['c', 'running'], ['d', 'running']);
    expect(store.following).not.toContain('a');
    streams.list(['a', 'running'], ['b', 'running'], ['c', 'running'], ['d', 'failed']);
    expect(store.following).toContain('a');
    streams.topics.get('a')?.({ type: 'snapshot', seq: 1, view: view('a', [node('plan', 0, { status: 'succeeded' }), node('fix', 1, { status: 'running' })]) });
    const a = store.state.value.runs.find(r => r.id === 'a');
    expect(a).toMatchObject({ current: 1, progress: 0.5 });
  });

  it('folds frames from a topic into the state', () => {
    const { streams, clock, store } = setup();
    streams.list(['a', 'running']);
    streams.topics.get('a')?.({ type: 'snapshot', seq: 1, view: view('a', [node('plan', 0, { status: 'running' })]) });
    streams.topics.get('a')?.(event('a', clock.time, { type: 'Message', path: 'plan', role: 'tool', text: 'Bash npm test' }));
    expect(store.state.value.ticker).toMatchObject({ kind: 'message', text: 'Bash npm test', ageMs: 0 });
    clock.advance(1500);
    expect(store.state.value.ticker).toMatchObject({ ageMs: 1500 });
  });

  it('goes cold when the client goes offline', () => {
    const { streams, store } = setup();
    streams.list(['a', 'running']);
    streams.online.value = false;
    expect(store.state.value.activity).toBe('cold');
    streams.online.value = true;
    expect(store.state.value.activity).toBe('erupt');
  });

  it('unsubscribes everything on stop', () => {
    const { streams, clock, store } = setup();
    streams.list(['a', 'running']);
    store.stop();
    expect(streams.topics.size).toBe(0);
    expect(streams.runs).toBeUndefined();
    expect(clock.ticks).toHaveLength(0);
  });
});
