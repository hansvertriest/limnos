/**
 * @mechanic rundown-feed
 * @responsibility Fetch and hold the spoken rundown of each buddy reply the voice asks for, per entry, while it streams.
 * @hides A browser class. Hides one request per entry id (never twice), the streamed text so far and its state (coming, done, failed), marking a rundown failed when the server answers an error, the stream is cut, no text came within the first-text timeout or the stream went quiet past the idle timeout, and aborting every open request on clear.
 * @interface request(entryId, reply, asked?, earlier?); progress(entryId) → { text so far, state } or none; a `version` signal that ticks when any rundown grows or ends; clear() aborts and forgets all.
 * @dependsOn ui-api-client, ui-api-contract
 * @rejected Fetching inside reply-narration: it would stop being a pure, synchronous decision of what to say, and its tests would need a network. Rejected too: Fetching inside speech-playback: playback says the utterances it is given; what a reply sounds like is not its secret.
 * @invariant A rundown is held only in memory for the voice: never stored or shown (r14).
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import type { RundownBody } from '../../contract/ui-api-contract';
import type { UiApiClient } from '../api/ui-api-client';

/** `coming`: on its way (maybe with some text); `done`: all of it is here; `failed`: say the reply literally. */
export type RundownState = 'coming' | 'done' | 'failed';

export interface RundownProgress {
  readonly text: string;
  readonly state: RundownState;
}

/** What reply-narration needs of the feed: ask for a rundown, and see how far it got. */
export interface RundownSource {
  request(entryId: string, reply: string, asked?: string, earlier?: string): void;
  progress(entryId: string): RundownProgress | undefined;
}

/** The part of the API client the feed uses. */
export type RundownApi = Pick<UiApiClient, 'rundown'>;

export interface RundownFeedOptions {
  /** How long the first text may take; past it the reply is said literally. */
  readonly firstTextMs?: number;
  /** How long the stream may go quiet once text came; past it the rundown fails (the rest is said literally). */
  readonly idleMs?: number;
}

interface Request {
  readonly abort: AbortController;
  progress: RundownProgress;
}

/** The rundowns of one voice session, by buddy entry id. */
export class RundownFeed implements RundownSource {
  private readonly requests = new Map<string, Request>();
  private readonly ticks = signal(0);

  constructor(private readonly api: RundownApi, private readonly options: RundownFeedOptions = {}) {}

  /** Ticks whenever a rundown grows, ends or fails. */
  public get version(): ReadonlySignal<number> {
    return this.ticks;
  }

  public request(entryId: string, reply: string, asked?: string, earlier?: string): void {
    if (this.requests.has(entryId)) {
      return;
    }
    const request: Request = { abort: new AbortController(), progress: { text: '', state: 'coming' } };
    this.requests.set(entryId, request);
    const body: RundownBody = { reply, ...asked !== undefined && asked !== '' ? { asked } : {}, ...earlier !== undefined && earlier !== '' ? { earlier } : {} };
    void this.read(entryId, request, body);
  }

  public progress(entryId: string): RundownProgress | undefined {
    return this.requests.get(entryId)?.progress;
  }

  /** Stop, press to talk or another subject: every open request is dropped and forgotten. */
  public clear(): void {
    for (const request of this.requests.values()) {
      request.abort.abort();
    }
    this.requests.clear();
    this.ticks.value += 1;
  }

  private async read(entryId: string, request: Request, body: RundownBody): Promise<void> {
    const current = (): boolean => this.requests.get(entryId) === request;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The first text, then every next chunk, must come in time: a stalled rundown must not hold the voice.
    const arm = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (current() && request.progress.state === 'coming') {
          this.settle(request, 'failed');
          request.abort.abort();
        }
      }, ms);
    };
    arm(this.options.firstTextMs ?? 10_000);
    try {
      for await (const chunk of this.api.rundown(body, request.abort.signal)) {
        if (!current() || request.progress.state !== 'coming') {
          return;
        }
        request.progress = { text: request.progress.text + chunk, state: 'coming' };
        this.ticks.value += 1;
        arm(this.options.idleMs ?? 6000);
      }
      if (current() && request.progress.state === 'coming') {
        this.settle(request, request.progress.text.trim() === '' ? 'failed' : 'done');
      }
    } catch {
      if (current() && request.progress.state === 'coming') {
        this.settle(request, 'failed');
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private settle(request: Request, state: RundownState): void {
    request.progress = { text: request.progress.text, state };
    this.ticks.value += 1;
  }
}
