import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STREAM_TOPIC_PARAM } from '../../contract/ui-api-contract';
import type { StreamFrame, StreamTopic } from '../../contract/ui-api-contract';
import { StreamMux } from './stream-mux';
import type { EventSourceLike } from './stream-mux';

class FakeSource implements EventSourceLike {
  public closed = false;
  private readonly listeners = new Map<string, ((event: Event) => void)[]>();

  constructor(public readonly url: string) {}

  public get topics(): StreamTopic[] {
    return new URL(this.url, 'http://x').searchParams.getAll(STREAM_TOPIC_PARAM).map(raw => JSON.parse(raw) as StreamTopic);
  }

  public addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
  }

  public close(): void {
    this.closed = true;
  }

  public emit(type: string, data?: StreamFrame): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener((data === undefined ? new Event(type) : { data: JSON.stringify(data) }) as Event);
    }
  }
}

let sources: FakeSource[];
let online: boolean[];
let queued: (() => void)[];
let mux: StreamMux;

const flush = (): void => {
  for (const run of queued.splice(0)) {
    run();
  }
};
const last = (): FakeSource => {
  const source = sources.at(-1);
  if (source === undefined) {
    throw new Error('no stream');
  }
  return source;
};

beforeEach(() => {
  vi.useFakeTimers();
  sources = [];
  online = [];
  queued = [];
  mux = new StreamMux(url => {
    const source = new FakeSource(url);
    sources.push(source);
    return source;
  }, up => online.push(up), { retryMinMs: 100, retryMaxMs: 400, defer: run => queued.push(run) });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the stream mux', () => {
  it('opens one stream for every topic subscribed in the same task, each topic once', () => {
    mux.subscribe({ topic: () => ({ kind: 'runs' }), onFrame: () => false });
    mux.subscribe({ topic: () => ({ kind: 'runs' }), onFrame: () => false });
    mux.subscribe({ topic: () => ({ kind: 'buddy', runId: 'r', pr: 'a:1' }), onFrame: () => false });
    expect(sources).toHaveLength(0);
    flush();
    expect(sources).toHaveLength(1);
    expect(last().topics).toEqual([{ kind: 'runs' }, { kind: 'buddy', runId: 'r', pr: 'a:1' }]);
  });

  it('hands each frame to the followers of its topic only', () => {
    const runs = vi.fn(() => false);
    const buddy = vi.fn(() => false);
    mux.subscribe({ topic: () => ({ kind: 'runs' }), onFrame: runs });
    mux.subscribe({ topic: () => ({ kind: 'buddy', runId: 'r', pr: 'a:1' }), onFrame: buddy });
    flush();
    last().emit('frame', { type: 'frame', topic: 'buddy:r:a:1', event: 'snapshot', data: { n: 1 } });
    expect(buddy).toHaveBeenCalledWith('snapshot', { n: 1 });
    expect(runs).not.toHaveBeenCalled();
  });

  it('reconnects with the topics left when one is dropped, and closes the stream when none are', () => {
    const stopRuns = mux.subscribe({ topic: () => ({ kind: 'runs' }), onFrame: () => false });
    const stopRun = mux.subscribe({ topic: () => ({ kind: 'run', runId: 'r' }), onFrame: () => false });
    flush();
    const first = last();
    stopRun();
    flush();
    expect(first.closed).toBe(true);
    expect(last().topics).toEqual([{ kind: 'runs' }]);
    stopRuns();
    flush();
    expect(last().closed).toBe(true);
    expect(sources).toHaveLength(2);
  });

  it('forgets a topic its follower is done with without reconnecting, and asks for a run after its last event', () => {
    let after: number | undefined;
    mux.subscribe({ topic: () => ({ kind: 'runs' }), onFrame: () => false });
    mux.subscribe({
      topic: () => ({ kind: 'run', runId: 'r', ...after !== undefined ? { after } : {} }),
      onFrame: (_event, data) => {
        after = 7;
        return (data as { type: string }).type === 'end';
      },
    });
    flush();
    last().emit('frame', { type: 'frame', topic: 'run:r', event: 'end', data: { type: 'end' } });
    expect(queued).toHaveLength(0);
    mux.subscribe({ topic: () => ({ kind: 'buddy', runId: 'r', pr: 'a' }), onFrame: () => false });
    flush();
    expect(last().topics.map(topic => topic.kind)).toEqual(['runs', 'buddy']);
  });

  it('keys a viewer topic by its review base, so a frame of the other base doesn\'t reach it', () => {
    const onFrame = vi.fn(() => false);
    mux.subscribe({ topic: () => ({ kind: 'viewer', runId: 'r', pr: 'x', base: 'parent' }), onFrame });
    flush();
    expect(last().topics).toEqual([{ kind: 'viewer', runId: 'r', pr: 'x', base: 'parent' }]);
    last().emit('frame', { type: 'frame', topic: 'viewer:r:x:run', event: 'status', data: null });
    expect(onFrame).not.toHaveBeenCalled();
    last().emit('frame', { type: 'frame', topic: 'viewer:r:x:parent', event: 'status', data: null });
    expect(onFrame).toHaveBeenCalledOnce();
  });

  it('reports a missing topic to its follower and stops following it', () => {
    const missing = vi.fn();
    const onFrame = vi.fn(() => false);
    mux.subscribe({ topic: () => ({ kind: 'viewer', runId: 'r', pr: 'x' }), onFrame, onMissing: missing });
    flush();
    last().emit('closed', { type: 'closed', topic: 'viewer:r:x', missing: true });
    last().emit('frame', { type: 'frame', topic: 'viewer:r:x', event: 'status', data: null });
    expect(missing).toHaveBeenCalledOnce();
    expect(onFrame).not.toHaveBeenCalled();
  });

  it('goes offline on an error, reconnects after a growing pause, and tells followers they missed frames', () => {
    const reconnected = vi.fn();
    mux.subscribe({ topic: () => ({ kind: 'runs' }), onFrame: () => false, onReconnect: reconnected });
    flush();
    last().emit('open');
    expect(reconnected).not.toHaveBeenCalled();
    last().emit('error');
    expect(online.at(-1)).toBe(false);
    vi.advanceTimersByTime(100);
    expect(sources).toHaveLength(2);
    last().emit('error');
    vi.advanceTimersByTime(100);
    expect(sources).toHaveLength(2);
    vi.advanceTimersByTime(100);
    expect(sources).toHaveLength(3);
    last().emit('open');
    expect(online.at(-1)).toBe(true);
    expect(reconnected).toHaveBeenCalledOnce();
  });
});
