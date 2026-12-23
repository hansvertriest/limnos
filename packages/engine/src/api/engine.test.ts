import { describe, expect, it } from 'vitest';
import { EventBus } from '../events/event-bus.js';
import type { Run } from '../run/run.js';
import { LiveRunHandle } from './engine.js';

describe('LiveRunHandle', () => {
  it('resolves done to the run that execute returns', async () => {
    const run = { id: 'r1', status: 'succeeded' } as unknown as Run;
    const handle = new LiveRunHandle('r1', new EventBus(), () => Promise.resolve(run));
    await expect(handle.done).resolves.toBe(run);
  });

  it('replays the events published before a client subscribes', async () => {
    const bus = new EventBus();
    const run = { id: 'r1' } as unknown as Run;
    const handle = new LiveRunHandle('r1', bus, () => {
      bus.publish({ runId: 'r1', type: 'RunStarted', pipeline: 'p' } as Parameters<EventBus['publish']>[0]);
      return Promise.resolve(run);
    });
    await handle.done;
    const seen: string[] = [];
    handle.subscribe(event => seen.push(event.type));
    expect(seen).toEqual(['RunStarted']);
  });
});
