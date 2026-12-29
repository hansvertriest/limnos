import { describe, expect, it } from 'vitest';
import type { EngineEvent } from './engine-event.js';
import { EventBus } from './event-bus.js';
import { EventJournal } from './event-journal.js';

describe('EventJournal', () => {
  it('appends every event of its run to events.jsonl and a plain line to run.log', () => {
    const events: EngineEvent[] = [];
    const lines: string[] = [];
    const bus = new EventBus();
    const journal = new EventJournal(bus, {
      appendEvent: (_id, event) => events.push(event),
      appendRunLog: (_id, line) => lines.push(line),
    });
    const detach = journal.attach('r1');
    bus.publish({ runId: 'r1', type: 'StepStarted', path: 'lint', kind: 'command' });
    bus.publish({ runId: 'r1', type: 'Log', path: 'lint', stream: 'stdout', text: 'ok\n' });
    bus.publish({ runId: 'r2', type: 'StepStarted', path: 'lint', kind: 'command' });
    detach();
    bus.publish({ runId: 'r1', type: 'StepFinished', path: 'lint', durationMs: 5, outputs: {} });
    expect(events.map(e => e.type)).toEqual(['StepStarted', 'Log']);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/ lint started \(command\)$/);
  });

  it('reports its own write errors once, as a run.log line and a Warning event, without recursing', () => {
    const seen: EngineEvent[] = [];
    const lines: string[] = [];
    const bus = new EventBus(undefined, error => {
      throw error;
    });
    bus.subscribe(event => seen.push(event));
    const journal = new EventJournal(bus, {
      appendEvent: () => {
        throw new Error('disk full');
      },
      appendRunLog: (_id, line) => lines.push(line),
    });
    journal.attach('r1');
    bus.publish({ runId: 'r1', type: 'StepStarted', path: 'lint', kind: 'command' });
    bus.publish({ runId: 'r1', type: 'StepFinished', path: 'lint', durationMs: 5, outputs: {} });
    const warnings = seen.filter(e => e.type === 'Warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ runId: 'r1', message: expect.stringMatching(/could not write the run journal \(StepStarted\): disk full/) as unknown });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/ warning: could not write the run journal/);
  });

  it('writes a step\'s own warning as its own run.log line', () => {
    const lines: string[] = [];
    const bus = new EventBus();
    new EventJournal(bus, { appendEvent: () => undefined, appendRunLog: (_id, line) => lines.push(line) }).attach('r1');
    bus.publish({ runId: 'r1', type: 'Warning', path: 'scope', message: 'too many open questions', source: 'step' });
    bus.publish({ runId: 'r1', type: 'Warning', path: 'scope', message: 'reused step changed' });
    expect(lines[0]).toMatch(/ step warning scope: too many open questions$/);
    expect(lines[1]).toMatch(/ warning scope: reused step changed$/);
  });
});
