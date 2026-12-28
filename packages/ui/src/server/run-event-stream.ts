/**
 * @mechanic run-event-stream
 * @responsibility Stream a run's engine events to the browser as Server-Sent Events, starting from a consistent snapshot.
 * @hides An SSE endpoint per run plus one for the run list. Hides joining snapshot and live events without a gap (it subscribes first, sends the run view as a `snapshot` frame whose SSE id is the last event it covers, then every later engine event with its sequence number as the SSE id; a reconnect with Last-Event-ID skips the snapshot and resumes after that event), heartbeats, closing the stream when the run ends (never when it pauses), and runs this server does not own: those are polled with getRun every few seconds and sent as fresh snapshots when they change, because their events live in another process (q3). A paused run has no handle, so after `RunPaused` the stream polls, and it follows live again (a fresh snapshot, then events) once a resume from this server gives the registry a new handle.
 * @interface handle(request, response, url) → whether it was a stream route. GET /api/runs/:id/events → snapshot frame, then event frames, then end; GET /api/events → run-list frames.
 * @dependsOn engine-api, live-run-registry, ui-api-contract, engine-event
 * @rejected WebSockets: two-way, needs a protocol and a dependency, while the browser only listens.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Engine, EngineEvent, RunHandle } from '@limnos/engine';
import { API_PREFIX } from '../contract/ui-api-contract.js';
import type { RunListFrame, RunStreamFrame, RunView } from '../contract/ui-api-contract.js';
import type { LiveRunRegistry } from './live-run-registry.js';

/** Where snapshots come from (the run view the `GET runs/:id` route answers). */
export interface RunViewSource {
  read(runId: string): Promise<RunView | undefined>;
}

export interface StreamTimings {
  /** How often a run this server doesn't own (and the run list) is polled. */
  readonly pollMs: number;
  /** How often a comment line keeps idle connections open. */
  readonly heartbeatMs: number;
}

const RUN_EVENTS = new RegExp(`^${API_PREFIX}/runs/([^/]+)/events$`);
const LIST_EVENTS = `${API_PREFIX}/events`;
const ENDING: ReadonlySet<EngineEvent['type']> = new Set(['RunFinished', 'RunFailed']);
/** Events that change a run's line in the run list. */
const LIST_CHANGES: ReadonlySet<EngineEvent['type']> = new Set(['RunStarted', 'StepStarted', 'RunFinished', 'RunFailed', 'RunPaused', 'RunResumed', 'PauseRequested', 'PauseCancelled']);

/** Where a stream's frames go: an SSE connection of its own, or one topic of the multiplexed stream. */
export interface FrameSink {
  readonly isClosed: boolean;
  onClose(cleanup: () => void): void;
  send(event: string, data: unknown, id?: number): void;
  /** Nothing more to send. */
  close(): void;
}

/** One open SSE connection: frames, heartbeats and its cleanup. */
export class SseConnection implements FrameSink {
  private readonly cleanups: (() => void)[] = [];
  private closed = false;

  constructor(private readonly response: ServerResponse, heartbeatMs: number, onClose: (connection: SseConnection) => void) {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'connection': 'keep-alive',
    });
    response.write(': limnos\n\n');
    const heartbeat = setInterval(() => this.comment('ping'), heartbeatMs);
    this.cleanups.push(() => clearInterval(heartbeat));
    response.on('close', () => {
      this.close();
      onClose(this);
    });
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  public onClose(cleanup: () => void): void {
    this.cleanups.push(cleanup);
  }

  public send(event: string, data: unknown, id?: number): void {
    if (this.closed) {
      return;
    }
    this.response.write(`${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const cleanup of this.cleanups.splice(0)) {
      cleanup();
    }
    this.response.end();
  }

  private comment(text: string): void {
    if (!this.closed) {
      this.response.write(`: ${text}\n\n`);
    }
  }
}

export class RunEventStream {
  private readonly connections = new Set<SseConnection>();

  constructor(
    private readonly engine: Engine,
    private readonly registry: LiveRunRegistry,
    private readonly views: RunViewSource,
    private readonly timings: StreamTimings,
  ) {}

  /** Opens a stream; false when `url` is not a stream route. */
  public async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (request.method !== 'GET') {
      return false;
    }
    if (url.pathname === LIST_EVENTS) {
      await this.followRunList(this.open(response));
      return true;
    }
    const match = RUN_EVENTS.exec(url.pathname);
    if (match?.[1] === undefined) {
      return false;
    }
    const runId = decodeURIComponent(match[1]);
    const view = await this.views.read(runId);
    if (view === undefined) {
      const text = JSON.stringify({ message: `no run ${runId}` });
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end(text);
      return true;
    }
    const lastEventId = Number(request.headers['last-event-id']);
    await this.followRun(this.open(response), runId, lastEventId, view);
    return true;
  }

  /**
   * Sends a run's frames to `sink` (snapshot, events, end), resuming after event `after` when it
   * is a sequence number; false when there is no such run.
   */
  public async followRun(sink: FrameSink, runId: string, after?: number, known?: RunView): Promise<boolean> {
    const view = known ?? await this.views.read(runId);
    if (view === undefined) {
      return false;
    }
    const resumeAfter = after !== undefined && Number.isInteger(after) && after >= 0 ? after : undefined;
    if (this.registry.handle(runId) !== undefined) {
      this.followLive(sink, runId, resumeAfter);
    } else {
      this.poll(sink, runId, view);
    }
    return true;
  }

  /** Ends every open stream (shutdown). */
  public closeAll(): void {
    for (const connection of [...this.connections]) {
      connection.close();
    }
  }

  private open(response: ServerResponse): SseConnection {
    const connection = new SseConnection(response, this.timings.heartbeatMs, closed => this.connections.delete(closed));
    this.connections.add(connection);
    return connection;
  }

  /**
   * An owned run: subscribe first (the handle replays every earlier event), then send the snapshot
   * with the last event it covers as its id, then each later event. On resume, events after
   * Last-Event-ID only.
   */
  private followLive(connection: FrameSink, runId: string, resumeAfter: number | undefined): void {
    const handle = this.registry.handle(runId);
    if (handle === undefined) {
      return;
    }
    let buffered: EngineEvent[] | undefined = [];
    let sentUpTo = resumeAfter ?? 0;
    const deliver = (event: EngineEvent): void => {
      if (event.seq <= sentUpTo) {
        return;
      }
      sentUpTo = event.seq;
      connection.send('event', { type: 'event', event } satisfies RunStreamFrame, event.seq);
      if (ENDING.has(event.type)) {
        connection.send('end', { type: 'end', status: event.type === 'RunFinished' ? 'succeeded' : 'failed' } satisfies RunStreamFrame);
        connection.close();
      } else if (event.type === 'RunPaused') {
        // The handle is done; whoever resumes the run continues the stream with a new one.
        stop();
        void this.views.read(runId).then(view => {
          if (view !== undefined && !connection.isClosed) {
            this.poll(connection, runId, view, handle);
          }
        }, () => connection.close());
      }
    };
    const stop = handle.subscribe(event => {
      if (buffered !== undefined) {
        buffered.push(event);
      } else {
        deliver(event);
      }
    });
    connection.onClose(stop);
    const flush = (): void => {
      const pending = buffered ?? [];
      buffered = undefined;
      for (const event of pending) {
        deliver(event);
      }
    };
    if (resumeAfter !== undefined) {
      flush();
      return;
    }
    // Everything published so far is in the snapshot; send it with the last of those as its id.
    const covered = buffered.at(-1)?.seq ?? 0;
    void this.views.read(runId).then(view => {
      if (view !== undefined && !connection.isClosed) {
        connection.send('snapshot', { type: 'snapshot', view, seq: covered } satisfies RunStreamFrame, covered);
        sentUpTo = covered;
      }
      flush();
    }, () => connection.close());
  }

  /**
   * A run another process (or nobody) runs, or a paused one: snapshots when it changes, until it
   * has ended. When this server gets a handle for it (other than `left`, the one a pause just
   * ended), the stream follows it live from there.
   */
  private poll(connection: FrameSink, runId: string, first: RunView, left?: RunHandle): void {
    let last = '';
    const sendIfChanged = (view: RunView): boolean => {
      const signature = JSON.stringify(view);
      if (signature !== last) {
        last = signature;
        connection.send('snapshot', { type: 'snapshot', view, seq: 0 } satisfies RunStreamFrame);
      }
      if (view.run.status !== 'running' && view.run.status !== 'paused') {
        connection.send('end', { type: 'end', status: view.run.status } satisfies RunStreamFrame);
        connection.close();
        return false;
      }
      return true;
    };
    if (!sendIfChanged(first)) {
      return;
    }
    const timer = setInterval(() => {
      const handle = this.registry.handle(runId);
      if (handle !== undefined && handle !== left) {
        clearInterval(timer);
        this.followLive(connection, runId, undefined);
        return;
      }
      void this.views.read(runId).then(view => {
        if (view !== undefined && !connection.isClosed) {
          sendIfChanged(view);
        }
      }, () => undefined);
    }, this.timings.pollMs);
    connection.onClose(() => clearInterval(timer));
  }

  /** The run list: sent first, then whenever a run of this engine starts or ends, and when polling sees a change. */
  public async followRunList(connection: FrameSink): Promise<void> {
    let last = '';
    const refresh = async (): Promise<void> => {
      const runs = await this.engine.listRuns();
      const signature = JSON.stringify(runs);
      if (signature !== last && !connection.isClosed) {
        last = signature;
        connection.send('runs', { type: 'runs', runs } satisfies RunListFrame);
      }
    };
    const stop = this.engine.subscribe(event => {
      if (LIST_CHANGES.has(event.type)) {
        void refresh().catch(() => undefined);
      }
    });
    const timer = setInterval(() => void refresh().catch(() => undefined), this.timings.pollMs);
    connection.onClose(() => {
      stop();
      clearInterval(timer);
    });
    await refresh();
  }
}
