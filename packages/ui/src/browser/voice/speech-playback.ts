/**
 * @mechanic speech-playback
 * @responsibility Read a queue of utterances aloud with the server's TTS voice, say which one sounds now, and go silent at once when asked.
 * @hides Fetching each sentence's audio from `/api/speech/speak` one ahead of playing, one reused `<audio>` element unlocked within the user's tap (iOS and Safari need this), skipping a sentence whose audio failed, and aborting the fetches and the playing on stop.
 * @interface `enqueue(utterances)`, `stop()`, `unlock()`; the `current` signal (the utterance sounding now, null when silent) and `playing`.
 * @dependsOn ui-api-client, reply-narration
 * @rejected The browser's `speechSynthesis` as a fallback: without a TTS server the buddy is text only, as asked, instead of a robot voice that sounds unlike the configured one.
 * @invariant only this class makes sound
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import type { Utterance } from './reply-narration';
import { encodeWav } from './wav';

/** The sound-making parts, apart so tests can stand in for them. */
export interface PlaybackEngines {
  /** The server's voice for `text`. Rejects if it can't. */
  fetchAudio(text: string, signal: AbortSignal): Promise<Blob>;
  /** Plays audio to its end; resolves early when `signal` aborts. */
  playAudio(audio: Blob, signal: AbortSignal): Promise<void>;
  /** Within a user's tap: lets audio play later without one. */
  unlock(): void;
}

interface Queued {
  readonly utterance: Utterance;
  audio?: Promise<Blob | undefined>;
}

/** The queue of sentences to say (with prefetch). */
export class SpeechPlayback {
  private readonly now = signal<Utterance | null>(null);
  private readonly busy = signal(false);
  private queue: Queued[] = [];
  private controller = new AbortController();

  constructor(private readonly engines: PlaybackEngines) {}

  /** The utterance being said now. */
  public get current(): ReadonlySignal<Utterance | null> {
    return this.now;
  }

  /** A queue is being read: from the first fetch to the end of the last sentence, or a stop. */
  public get playing(): ReadonlySignal<boolean> {
    return this.busy;
  }

  public enqueue(utterances: readonly Utterance[]): void {
    const fresh = utterances.filter(utterance => utterance.text.trim() !== '');
    if (fresh.length === 0) {
      return;
    }
    this.queue.push(...fresh.map(utterance => ({ utterance })));
    if (this.busy.value) {
      this.fetchAhead(this.queue[0], this.controller.signal);
    } else {
      void this.run(this.controller.signal);
    }
  }

  /** Silence now: what plays stops, what is queued or fetching is dropped. */
  public stop(): void {
    this.controller.abort();
    this.controller = new AbortController();
    this.queue = [];
    this.busy.value = false;
    this.now.value = null;
  }

  public unlock(): void {
    this.engines.unlock();
  }

  private fetchAhead(item: Queued | undefined, abort: AbortSignal): void {
    if (item !== undefined && item.audio === undefined) {
      item.audio = this.engines.fetchAudio(item.utterance.text, abort).catch(() => undefined);
    }
  }

  private async run(abort: AbortSignal): Promise<void> {
    this.busy.value = true;
    while (this.queue.length > 0 && !abort.aborted) {
      const item = this.queue.shift() as Queued;
      this.fetchAhead(item, abort);
      this.fetchAhead(this.queue[0], abort);
      const audio = await item.audio;
      if (abort.aborted) {
        return;
      }
      if (audio === undefined) {
        // The TTS server failed on this one: skip it, the text is on screen.
        continue;
      }
      this.now.value = item.utterance;
      try {
        await this.engines.playAudio(audio, abort);
      } catch {
        // It couldn't be played: go on with the next.
      }
    }
    if (!abort.aborted) {
      this.busy.value = false;
      this.now.value = null;
    }
  }
}

/** The browser's: one `<audio>` element, reused so the unlock carries over. */
export function browserEngines(speak: (text: string, signal: AbortSignal) => Promise<Blob>): PlaybackEngines {
  let element: HTMLAudioElement | undefined;
  const audio = (): HTMLAudioElement => element ??= new Audio();
  return {
    fetchAudio: speak,
    playAudio: (blob, abort) => new Promise<void>((resolve, reject) => {
      if (abort.aborted) {
        resolve();
        return;
      }
      const player = audio();
      const url = URL.createObjectURL(blob);
      const done = (error?: unknown): void => {
        player.onended = null;
        player.onerror = null;
        abort.removeEventListener('abort', aborted);
        URL.revokeObjectURL(url);
        if (error !== undefined) {
          reject(error instanceof Error ? error : new Error('The audio could not be played.'));
        } else {
          resolve();
        }
      };
      const aborted = (): void => {
        player.pause();
        done();
      };
      abort.addEventListener('abort', aborted);
      player.onended = () => done();
      player.onerror = () => done(new Error('The audio could not be played.'));
      player.src = url;
      player.play().catch(done);
    }),
    unlock: () => {
      const player = audio();
      const url = URL.createObjectURL(encodeWav(new Float32Array(160)));
      player.src = url;
      void player.play().catch(() => undefined).finally(() => URL.revokeObjectURL(url));
    },
  };
}
