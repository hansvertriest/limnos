import { describe, expect, it } from 'vitest';
import type { RundownBody } from '../../contract/ui-api-contract';
import { RundownFeed } from './rundown-feed';
import type { RundownApi } from './rundown-feed';

/** An API whose stream the test drives: `push` a chunk, `end` it, or `fail` it. */
class FakeApi implements RundownApi {
  public readonly bodies: RundownBody[] = [];
  public readonly signals: AbortSignal[] = [];
  private queue: (string | Error | null)[] = [];
  private wake: (() => void) | undefined;

  public async *rundown(body: RundownBody, signal: AbortSignal): AsyncIterable<string> {
    this.bodies.push(body);
    this.signals.push(signal);
    for (;;) {
      while (this.queue.length === 0) {
        await new Promise<void>(resolve => {
          this.wake = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal.aborted) {
          throw new Error('aborted');
        }
      }
      const next = this.queue.shift();
      if (next === null || next === undefined) {
        return;
      }
      if (next instanceof Error) {
        throw next;
      }
      yield next;
    }
  }

  public push(item: string | Error | null): void {
    this.queue.push(item);
    this.wake?.();
  }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('RundownFeed', () => {
  it('asks once per entry and holds the text as it streams, ticking its version', async () => {
    const api = new FakeApi();
    const feed = new RundownFeed(api);
    const before = feed.version.value;
    feed.request('e1', 'reply', 'asked?', '');
    feed.request('e1', 'reply again');
    expect(api.bodies).toEqual([{ reply: 'reply', asked: 'asked?' }]);
    expect(feed.progress('e1')).toEqual({ text: '', state: 'coming' });
    api.push('One. ');
    await flush();
    expect(feed.progress('e1')).toEqual({ text: 'One. ', state: 'coming' });
    api.push('Two.');
    api.push(null);
    await flush();
    expect(feed.progress('e1')).toEqual({ text: 'One. Two.', state: 'done' });
    expect(feed.version.value).toBeGreaterThan(before);
    expect(feed.progress('other')).toBeUndefined();
  });

  it('marks a rundown failed when the server fails, or says nothing', async () => {
    const failing = new FakeApi();
    const feed = new RundownFeed(failing);
    feed.request('e1', 'reply');
    failing.push(new Error('502'));
    await flush();
    expect(feed.progress('e1')?.state).toBe('failed');

    const empty = new FakeApi();
    const quiet = new RundownFeed(empty);
    quiet.request('e1', 'reply');
    empty.push(null);
    await flush();
    expect(quiet.progress('e1')?.state).toBe('failed');
  });

  it('fails and aborts a rundown whose first text does not come in time', async () => {
    const api = new FakeApi();
    const feed = new RundownFeed(api, { firstTextMs: 10 });
    feed.request('e1', 'reply');
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(feed.progress('e1')?.state).toBe('failed');
    expect(api.signals[0]?.aborted).toBe(true);
  });

  it('fails and aborts a rundown that stalls after its first text', async () => {
    const api = new FakeApi();
    const feed = new RundownFeed(api, { firstTextMs: 1000, idleMs: 10 });
    feed.request('e1', 'reply');
    api.push('One. ');
    await flush();
    expect(feed.progress('e1')).toEqual({ text: 'One. ', state: 'coming' });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(feed.progress('e1')).toEqual({ text: 'One. ', state: 'failed' });
    expect(api.signals[0]?.aborted).toBe(true);
  });

  it('clear aborts every open request and forgets them', async () => {
    const api = new FakeApi();
    const feed = new RundownFeed(api);
    feed.request('e1', 'a');
    feed.request('e2', 'b');
    feed.clear();
    expect(api.signals.every(signal => signal.aborted)).toBe(true);
    expect(feed.progress('e1')).toBeUndefined();
    await flush();
    expect(feed.progress('e1')).toBeUndefined();
  });
});
