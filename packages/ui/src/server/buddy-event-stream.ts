/**
 * @mechanic buddy-event-stream
 * @responsibility Stream one PR's Review Buddy to the browser as Server-Sent Events: the whole view first, then every change as it happens.
 * @hides An SSE endpoint per PR on the run event stream's connection (heartbeats, cleanup). Hides subscribing before the snapshot is taken so no frame falls between, and unsubscribing when the browser goes.
 * @interface handle(request, response, url) → whether it was the buddy stream route. GET /api/runs/:id/review/:repo/buddy/events → a `snapshot` frame, then `entry`, `delta`, `status`, `fixes` and `comments` frames; it stays open until the browser closes it.
 * @dependsOn review-buddy, ui-api-contract, run-event-stream
 * @rejected Streaming each reply in the POST that sent the message: a reload, a second tab or the greeting (which no message starts) would miss it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { API_PREFIX } from '../contract/ui-api-contract.js';
import type { BuddyFrame } from '../contract/ui-api-contract.js';
import { SseConnection } from './run-event-stream.js';
import type { FrameSink } from './run-event-stream.js';
import type { ReviewBuddy } from './buddy/review-buddy.js';

const BUDDY_EVENTS = new RegExp(`^${API_PREFIX}/runs/([^/]+)/review/([^/]+)/buddy/events$`);

export class BuddyEventStream {
  private readonly connections = new Set<SseConnection>();

  constructor(private readonly buddy: ReviewBuddy, private readonly heartbeatMs: number) {}

  public async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const match = request.method === 'GET' ? BUDDY_EVENTS.exec(url.pathname) : null;
    if (match?.[1] === undefined || match[2] === undefined) {
      return false;
    }
    let runId: string;
    let repo: string;
    try {
      runId = decodeURIComponent(match[1]);
      repo = decodeURIComponent(match[2]);
    } catch {
      // A malformed `%` escape: the request is wrong, not the server.
      response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ message: 'the run id or repo in the path is not valid URL encoding' }));
      return true;
    }
    const followed = await this.follow(runId, repo, () => {
      const open = new SseConnection(response, this.heartbeatMs, closed => this.connections.delete(closed));
      this.connections.add(open);
      return open;
    });
    if (!followed) {
      const text = JSON.stringify({ message: `no repo ${repo} in run ${runId}` });
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end(text);
    }
    return true;
  }

  /**
   * Sends one PR's buddy frames to the sink `open` makes once the PR is known: the snapshot, then
   * every change; false (and no sink) when the run has no such PR.
   */
  public async follow(runId: string, pr: string, open: () => FrameSink): Promise<boolean> {
    // Frames that arrive while the sink opens are held, then sent after the snapshot.
    const held: BuddyFrame[] = [];
    const live: { sink?: FrameSink } = {};
    const followed = await this.buddy.subscribe(runId, pr, frame => {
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
