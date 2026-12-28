/** @mechanic ui-api-client */
import { routes, streamTopicKey } from '../../contract/ui-api-contract';
import type { StreamFrame, StreamTopic } from '../../contract/ui-api-contract';

/** What the mux needs of an EventSource (a fake in tests). */
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

/** One follower of a topic. */
export interface TopicSubscription {
  /** The topic as it should be asked for now (a run's `after` moves on as its events arrive). */
  readonly topic: () => StreamTopic;
  /** A frame of the topic; true when the follower is done with it. */
  readonly onFrame: (event: string, data: unknown) => boolean;
  /** The stream came back after it dropped: what was sent meanwhile is lost. */
  readonly onReconnect?: () => void;
  /** The server has no such topic. */
  readonly onMissing?: () => void;
}

export interface StreamMuxOptions {
  readonly retryMinMs: number;
  readonly retryMaxMs: number;
  /** Runs a reconnect after the current task, so a screen change's several (un)subscribes make one. */
  readonly defer?: (run: () => void) => void;
}

/**
 * Every stream of a tab on one EventSource (`GET /api/stream`): a browser opens six connections
 * to a host, and a stream holds one for as long as it is open. A change of topics reconnects with
 * the new list (each topic starts again with its snapshot, a run resumes after its last event);
 * a dropped stream reconnects after a growing pause.
 */
export class StreamMux {
  private readonly subscriptions = new Set<TopicSubscription & { readonly key: string }>();
  private source: EventSourceLike | undefined;
  private scheduled = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private pause: number;
  private dropped = false;
  private readonly defer: (run: () => void) => void;

  constructor(
    private readonly open: EventSourceFactory,
    private readonly online: (up: boolean) => void,
    private readonly options: StreamMuxOptions,
  ) {
    this.pause = options.retryMinMs;
    this.defer = options.defer ?? (run => setTimeout(run, 0));
  }

  public subscribe(subscription: TopicSubscription): () => void {
    const entry = { ...subscription, key: streamTopicKey(subscription.topic()) };
    this.subscriptions.add(entry);
    this.reconnectSoon();
    return () => {
      if (this.subscriptions.delete(entry)) {
        this.reconnectSoon();
      }
    };
  }

  private reconnectSoon(): void {
    if (this.scheduled) {
      return;
    }
    this.scheduled = true;
    this.defer(() => {
      this.scheduled = false;
      this.connect();
    });
  }

  private connect(): void {
    this.source?.close();
    this.source = undefined;
    if (this.retry !== undefined) {
      clearTimeout(this.retry);
      this.retry = undefined;
    }
    const topics = new Map<string, StreamTopic>();
    for (const subscription of this.subscriptions) {
      if (!topics.has(subscription.key)) {
        topics.set(subscription.key, subscription.topic());
      }
    }
    if (topics.size === 0) {
      return;
    }
    const source = this.open(routes.stream([...topics.values()]));
    this.source = source;
    const current = (): boolean => this.source === source;
    source.addEventListener('open', () => {
      if (!current()) {
        return;
      }
      this.pause = this.options.retryMinMs;
      this.online(true);
      if (this.dropped) {
        this.dropped = false;
        for (const subscription of [...this.subscriptions]) {
          subscription.onReconnect?.();
        }
      }
    });
    source.addEventListener('error', () => {
      if (!current()) {
        return;
      }
      // Reconnect ourselves, with the topics as they are now, not EventSource's stale URL.
      source.close();
      this.source = undefined;
      this.online(false);
      this.dropped = true;
      this.retry = setTimeout(() => this.connect(), this.pause);
      this.pause = Math.min(this.pause * 2, this.options.retryMaxMs);
    });
    const onMessage = (event: Event): void => {
      if (current()) {
        this.online(true);
        this.deliver(JSON.parse((event as MessageEvent<string>).data) as StreamFrame);
      }
    };
    source.addEventListener('frame', onMessage);
    source.addEventListener('closed', onMessage);
  }

  private deliver(frame: StreamFrame): void {
    for (const subscription of [...this.subscriptions]) {
      if (subscription.key !== frame.topic) {
        continue;
      }
      if (frame.type === 'frame') {
        if (subscription.onFrame(frame.event, frame.data)) {
          // The server ends such a topic itself: no reconnect needed to drop it.
          this.subscriptions.delete(subscription);
        }
      } else if (frame.missing) {
        this.subscriptions.delete(subscription);
        subscription.onMissing?.();
      }
    }
  }
}
