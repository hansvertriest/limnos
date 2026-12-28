/**
 * @mechanic buddy-event-stream
 * @responsibility Stream one review subject's Review Buddy (a PR's or a step's) to the browser as Server-Sent Events: the whole view first, then every change as it happens.
 * @hides An SSE endpoint per subject on the run event stream's connection (heartbeats, cleanup). Hides mapping a step's path segment to its subject key (`~steps/<path>`), subscribing before the snapshot is taken so no frame falls between, and unsubscribing when the browser goes.
 * @interface handle(request, response, url) → whether it was a buddy stream route. GET /api/runs/:id/review/:pr/buddy/events or /api/runs/:id/steps/:path/buddy/events → a `snapshot` frame, then `entry`, `delta`, `status`, `fixes` and `comments` frames (a step's carry its output review); it stays open until the browser closes it. follow(run, subject key, open) → whether the subject exists, for event-mux.
 * @dependsOn review-buddy, ui-api-contract, run-event-stream
 * @rejected Streaming each reply in the POST that sent the message: a reload, a second tab or the greeting (which no message starts) would miss it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { API_PREFIX, subjectKey } from '../contract/ui-api-contract.js';
import type { BuddyFrame } from '../contract/ui-api-contract.js';
import { SseConnection } from './run-event-stream.js';
import type { FrameSink } from './run-event-stream.js';
import type { ReviewBuddy } from './buddy/review-buddy.js';

const PR_BUDDY_EVENTS = new RegExp(`^${API_PREFIX}/runs/([^/]+)/review/([^/]+)/buddy/events$`);
const STEP_BUDDY_EVENTS = new RegExp(`^${API_PREFIX}/runs/([^/]+)/steps/([^/]+)/buddy/events$`);

export class BuddyEventStream {
  private readonly connections = new Set<SseConnection>();

  constructor(private readonly buddy: ReviewBuddy, private readonly heartbeatMs: number) {}

  public async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (request.method !== 'GET') {
      return false;
    }
    const pr = PR_BUDDY_EVENTS.exec(url.pathname);
    const step = pr === null ? STEP_BUDDY_EVENTS.exec(url.pathname) : null;
    const match = pr ?? step;
    if (match?.[1] === undefined || match[2] === undefined) {
      return false;
    }
    let runId: string;
    let key: string;
    try {
      runId = decodeURIComponent(match[1]);
      const segment = decodeURIComponent(match[2]);
      key = step === null ? segment : subjectKey({ kind: 'step', path: segment });
    } catch {
      // A malformed `%` escape: the request is wrong, not the server.
      response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ message: 'the run id or review subject in the path is not valid URL encoding' }));
      return true;
    }
    const followed = await this.follow(runId, key, () => {
      const open = new SseConnection(response, this.heartbeatMs, closed => this.connections.delete(closed));
      this.connections.add(open);
      return open;
    });
    if (!followed) {
      const text = JSON.stringify({ message: `no review subject ${key} in run ${runId}` });
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end(text);
    }
    return true;
  }

  /**
   * Sends one subject's buddy frames (by its subject key) to the sink `open` makes once the subject
   * is known: the snapshot, then every change; false (and no sink) when the run has no such subject.
   */
  public async follow(runId: string, key: string, open: () => FrameSink): Promise<boolean> {
    // Frames that arrive while the sink opens are held, then sent after the snapshot.
    const held: BuddyFrame[] = [];
    const live: { sink?: FrameSink } = {};
    const followed = await this.buddy.subscribe(runId, key, frame => {
      if (live.sink === undefined) {
        held.push(frame);
      } else {
        live.sink.send(frame.type, frame);
      }
    });
    if (followed === undefined) {
      return false;
    }
    const sink = open();
    sink.onClose(followed.stop);
    sink.send('snapshot', { type: 'snapshot', view: followed.view } satisfies BuddyFrame);
    live.sink = sink;
    for (const frame of held) {
      sink.send(frame.type, frame);
    }
    return true;
  }

  public closeAll(): void {
    for (const connection of [...this.connections]) {
      connection.close();
    }
  }
}
