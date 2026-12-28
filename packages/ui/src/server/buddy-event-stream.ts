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
    // Frames that arrive while the connection opens are held, then sent after the snapshot.
    const held: BuddyFrame[] = [];
    const live: { connection?: SseConnection } = {};
    const followed = await this.buddy.subscribe(runId, repo, frame => {
      if (live.connection === undefined) {
        held.push(frame);
      } else {
        live.connection.send(frame.type, frame);
      }
    });
    if (followed === undefined) {
      const text = JSON.stringify({ message: `no repo ${repo} in run ${runId}` });
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end(text);
      return true;
    }
    const open = new SseConnection(response, this.heartbeatMs, closed => this.connections.delete(closed));
    this.connections.add(open);
    open.onClose(followed.stop);
    open.send('snapshot', { type: 'snapshot', view: followed.view } satisfies BuddyFrame);
    live.connection = open;
    for (const frame of held) {
      open.send(frame.type, frame);
    }
    return true;
  }

  public closeAll(): void {
    for (const connection of [...this.connections]) {
      connection.close();
    }
  }
}
