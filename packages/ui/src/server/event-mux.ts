/**
 * @mechanic event-mux
 * @responsibility Give each browser tab one long-lived connection: stream every topic it follows (the run list, a run, a review subject's buddy, a PR's dyffle page changes) as one Server-Sent Events stream.
 * @hides Why there is one: a browser opens at most six HTTP/1.1 connections per host, and every open stream holds one, so three tabs with a stream per topic stalled every API call. Hides parsing and capping the topics of `GET /api/stream`, a sink per topic over the one connection (a topic that ends closes its sink, not the connection), tagging each frame with its topic's key, and reporting a topic that doesn't exist.
 * @interface handle(request, response, url) → whether it was the stream route; closeAll(). A `buddy` topic's `pr` is a subject key: a PR's id (unchanged on the wire) or a step's `~steps/<path>`, whose `comments` frames carry its output review. A `viewer` topic carries the review base its page shows (`base`, `run` or `parent`; the run's default when absent or not one of them, its key `viewer:<run>:<pr>:<base>` when given), so the checks becoming ready under one base reach only the pages showing that base; a base the run doesn't offer is a topic not found. There is no topic for the Steps list: the browser reloads it on the run topic's `StepFinished`, `StepReused` and `StepFailed` events.
 * @dependsOn run-event-stream, buddy-event-stream, review-viewer, ui-api-contract, review-base
 * @rejected A topic for the Steps list: the run topic's step events already say when it changes.
 * @rejected A new connection per topic change kept open alongside the old: the point is one. A POST that changes a connection's topics: it needs connection ids and the reconnect costs no more than a snapshot per topic.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { API_PREFIX, MAX_STREAM_TOPICS, STREAM_TOPIC_PARAM, isReviewBase, streamTopicKey } from '../contract/ui-api-contract.js';
import type { StreamFrame, StreamTopic } from '../contract/ui-api-contract.js';
import type { BuddyEventStream } from './buddy-event-stream.js';
import { SseConnection } from './run-event-stream.js';
import type { FrameSink, RunEventStream } from './run-event-stream.js';
import type { ReviewViewer } from './review-viewer/review-viewer.js';

const STREAM = `${API_PREFIX}/stream`;

/** One topic on the shared connection: closing it says so on the stream, the connection stays. */
class TopicSink implements FrameSink {
  private readonly cleanups: (() => void)[] = [];
  private closed = false;

  constructor(private readonly connection: SseConnection, private readonly topic: string) {
    connection.onClose(() => this.finish());
  }

  public get isClosed(): boolean {
    return this.closed || this.connection.isClosed;
  }

  public onClose(cleanup: () => void): void {
    if (this.isClosed) {
      cleanup();
      return;
    }
    this.cleanups.push(cleanup);
  }

  public send(event: string, data: unknown): void {
    if (!this.isClosed) {
      this.connection.send('frame', { type: 'frame', topic: this.topic, event, data } satisfies StreamFrame);
    }
  }

  public close(): void {
    if (this.isClosed) {
      return;
    }
    this.connection.send('closed', { type: 'closed', topic: this.topic, missing: false } satisfies StreamFrame);
    this.finish();
  }

  /** Stops without a word on the stream (the topic is reported missing instead). */
  public discard(): void {
    this.finish();
  }

  private finish(): void {
    this.closed = true;
    for (const cleanup of this.cleanups.splice(0)) {
      cleanup();
    }
  }
}

/** Parses one `t` parameter; undefined when it is not a topic. */
function parseTopic(raw: string): StreamTopic | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const topic = value as { readonly kind?: unknown; readonly after?: unknown; readonly [field: string]: unknown };
  const text = (name: string): string | undefined => typeof topic[name] === 'string' && topic[name] !== '' ? topic[name] : undefined;
  const runId = text('runId');
  switch (topic.kind) {
    case 'runs':
      return { kind: 'runs' };
    case 'run':
      return runId === undefined ? undefined : { kind: 'run', runId, ...typeof topic.after === 'number' ? { after: topic.after } : {} };
    case 'buddy': {
      const pr = text('pr');
      return runId === undefined || pr === undefined ? undefined : { kind: topic.kind, runId, pr };
    }
    case 'viewer': {
      const pr = text('pr');
      const base = topic['base'];
      return runId === undefined || pr === undefined ? undefined : { kind: topic.kind, runId, pr, ...isReviewBase(base) ? { base } : {} };
    }
    default:
      return undefined;
  }
}

export class EventMux {
  private readonly connections = new Set<SseConnection>();

  constructor(
    private readonly runs: RunEventStream,
    private readonly buddy: BuddyEventStream,
    private readonly viewer: ReviewViewer,
    private readonly heartbeatMs: number,
  ) {}

  public handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (request.method !== 'GET' || url.pathname !== STREAM) {
      return Promise.resolve(false);
    }
    const raw = url.searchParams.getAll(STREAM_TOPIC_PARAM);
    const topics = raw.map(parseTopic);
    if (raw.length === 0 || raw.length > MAX_STREAM_TOPICS || topics.some(topic => topic === undefined)) {
      response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ message: `a stream follows 1 to ${MAX_STREAM_TOPICS} topics, each a JSON topic` }));
      return Promise.resolve(true);
    }
    const connection = new SseConnection(response, this.heartbeatMs, closed => this.connections.delete(closed));
    this.connections.add(connection);
    const seen = new Set<string>();
    for (const topic of topics as StreamTopic[]) {
      const key = streamTopicKey(topic);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      void this.follow(connection, topic, key).catch(() => false).then(found => {
        if (!found) {
          connection.send('closed', { type: 'closed', topic: key, missing: true } satisfies StreamFrame);
        }
      });
    }
    return Promise.resolve(true);
  }

  public closeAll(): void {
    for (const connection of [...this.connections]) {
      connection.close();
    }
  }

  private async follow(connection: SseConnection, topic: StreamTopic, key: string): Promise<boolean> {
    switch (topic.kind) {
      case 'runs':
        await this.runs.followRunList(new TopicSink(connection, key));
        return true;
      case 'run':
        return this.runs.followRun(new TopicSink(connection, key), topic.runId, topic.after);
      case 'buddy':
        return this.buddy.follow(topic.runId, topic.pr, () => new TopicSink(connection, key));
      case 'viewer': {
        const sink = new TopicSink(connection, key);
        const found = await this.viewer.follow(topic.runId, topic.pr, topic.base, sink);
        if (!found) {
          sink.discard();
        }
        return found;
      }
    }
  }
}
