/**
 * @mechanic event-bus
 * @responsibility Deliver typed engine events from the components that cause them to any number of subscribers.
 * @hides An Observer. Hides subscriber bookkeeping, per-run filtering, sequence numbers and isolating a throwing subscriber so it can't break a run.
 * @interface publish(engine-event); subscribe(listener, { runId? }) → unsubscribe; continueAfter(run id, seq) for a run taken up from disk.
 * @dependsOn engine-event
 * @rejected Callbacks passed down through every runner: each new consumer changes every signature.
 */
import type { EngineEvent, EventInput } from './engine-event.js';

export type EventListener = (event: EngineEvent) => void;

export interface EventFilter {
  readonly runId?: string;
}

/** Publishing side of the bus, which is all a runner needs. */
export interface EventPublisher {
  publish(event: EventInput): EngineEvent;
}

export interface EventSource {
  subscribe(listener: EventListener, filter?: EventFilter): () => void;
}

export class EventBus implements EventPublisher, EventSource {
  private readonly subscribers = new Set<{ listener: EventListener; filter: EventFilter }>();
  private readonly sequences = new Map<string, number>();

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly onListenerError: (error: unknown) => void = () => undefined,
  ) {}

  public publish(input: EventInput): EngineEvent {
    const seq = (this.sequences.get(input.runId) ?? 0) + 1;
    this.sequences.set(input.runId, seq);
    const event = { ...input, seq, time: this.now().toISOString() } as EngineEvent;
    for (const { listener, filter } of [...this.subscribers]) {
      if (filter.runId !== undefined && filter.runId !== event.runId) {
        continue;
      }
      try {
        listener(event);
      } catch (error) {
        this.onListenerError(error);
      }
    }
    return event;
  }

  /**
   * Numbers a run's next event after `seq`: a run taken up from disk (a resumed one) continues its
   * `events.jsonl`. Never numbers backwards.
   */
  public continueAfter(runId: string, seq: number): void {
    this.sequences.set(runId, Math.max(this.sequences.get(runId) ?? 0, seq));
  }

  public subscribe(listener: EventListener, filter: EventFilter = {}): () => void {
    const subscriber = { listener, filter };
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }
}
