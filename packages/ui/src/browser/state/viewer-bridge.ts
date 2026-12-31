/**
 * @mechanic viewer-bridge
 * @responsibility Hand the dyffle page in the review's frame its PR's live events (checks indexing, a new head, a saved review) from the tab's one stream, so the frame holds no connection of its own.
 * @hides The page's side of it (the viewer puts a stand-in for `new EventSource('events')` in the page), the message shape `{ limnosViewer: 1, event, data }` both ways, waiting for the page's `ready` (posting before it listens is lost) and then arming it with `open` and the last `status`, and posting only to the frame's own window (the frame's origin is opaque, so the target is `*`).
 * @interface attach(runId, pr, base, frame) → detach (the base the frame's viewer path was made for, so its topic is `viewer:<run>:<pr>:<base>`; attach again when it changes); `frame` gives the frame's window when it is there.
 * @dependsOn ui-api-client, review-base
 * @rejected The frame's own EventSource: one more connection per tab, and with the run list's and the buddy's three tabs exhausted the browser's six per host. Making the frame's `events` end at once: the page reloads its whole index each time its stream reopens.
 */
import type { UiApiClient } from '../api/ui-api-client';
import type { ReviewBase } from '../../contract/ui-api-contract';

/** The frame's window, as far as the bridge posts to it. */
export interface FrameWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}

/** Where the page's messages arrive (the app's window). */
export interface MessageHost {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export class ViewerBridge {
  constructor(private readonly api: Pick<UiApiClient, 'streamViewer'>, private readonly host: MessageHost) {}

  public attach(runId: string, pr: string, base: ReviewBase | undefined, frame: () => FrameWindow | null): () => void {
    let ready = false;
    let status: unknown;
    const post = (event: string, data: unknown): void => {
      frame()?.postMessage({ limnosViewer: 1, event, data }, '*');
    };
    const onMessage = (message: MessageEvent): void => {
      const data = message.data as { readonly limnosViewer?: unknown; readonly ready?: unknown } | null;
      const own = frame();
      if (own === null || message.source !== own || typeof data !== 'object' || data === null || data.limnosViewer !== 1 || data.ready !== true) {
        return;
      }
      // A (re)loaded page: arm its reconnect handling, then tell it where the checks are.
      ready = true;
      post('open', null);
      if (status !== undefined) {
        post('status', status);
      }
    };
    this.host.addEventListener('message', onMessage);
    const stop = this.api.streamViewer(runId, pr, base, (event, data) => {
      if (event === 'status') {
        status = data;
      }
      if (ready) {
        post(event, data);
      }
    });
    return () => {
      stop();
      this.host.removeEventListener('message', onMessage);
    };
  }
}
