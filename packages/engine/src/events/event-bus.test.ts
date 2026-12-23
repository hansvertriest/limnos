import { describe, expect, it } from 'vitest';
import type { EngineEvent } from './engine-event.js';
import { EventBus } from './event-bus.js';

describe('EventBus', () => {
  it('numbers events per run and stamps their time', () => {
    const bus = new EventBus(() => new Date('2026-12-23T14:12:00Z'));
    const seen: EngineEvent[] = [];
    bus.subscribe(event => seen.push(event));
    bus.publish({ runId: 'a', type: 'Warning', message: 'one' });
    bus.publish({ runId: 'b', type: 'Warning', message: 'two' });
    bus.publish({ runId: 'a', type: 'Warning', message: 'three' });
    expect(seen.map(e => [e.runId, e.seq])).toEqual([['a', 1], ['b', 1], ['a', 2]]);
    expect(seen[0]?.time).toBe('2026-12-23T14:12:00.000Z');
  });

  it('filters by run id and stops after unsubscribe', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    const unsubscribe = bus.subscribe(event => seen.push(event.runId), { runId: 'a' });
    bus.publish({ runId: 'b', type: 'Warning', message: 'x' });
    bus.publish({ runId: 'a', type: 'Warning', message: 'x' });
    unsubscribe();
    bus.publish({ runId: 'a', type: 'Warning', message: 'x' });
    expect(seen).toEqual(['a']);
  });

  it('isolates a throwing subscriber', () => {
    const errors: unknown[] = [];
    const bus = new EventBus(undefined, error => errors.push(error));
    const seen: number[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe(event => seen.push(event.seq));
    expect(() => bus.publish({ runId: 'a', type: 'Warning', message: 'x' })).not.toThrow();
    expect(seen).toEqual([1]);
    expect(errors).toHaveLength(1);
  });
});
