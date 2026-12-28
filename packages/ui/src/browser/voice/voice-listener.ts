/**
 * @mechanic voice-listener
 * @responsibility Turn the microphone into finished utterances as text, one transcription per utterance, cut either by the user holding the talk control or by voice activity, and report how loud the mic is.
 * @hides Opening the microphone once per session (echo cancellation and noise suppression on), reading its frames through an AudioContext, the level meter, recording between begin and end plus a short tail so the last syllable isn't clipped, hands-free cutting by a loudness gate with a pre-roll so the first syllable isn't either, pausing while a reply is read (the mic would hear it), dropping blips too short to be speech, downsampling and WAV encoding, the call to speech to text, and delivering transcripts in the order they were spoken.
 * @interface `start(capture)` with capture `held` or `voice`, `stop()`, `setCapture(capture)`, `pause()`/`resume()` (voice), `begin()`/`end(cancel?)` (held); the `state` (off, starting, idle, hearing, transcribing) and `level` (0…1) signals; events `utterance(text)`, `blocked(message)` (no microphone) and `error(message)`.
 * @dependsOn ui-api-client
 * @rejected `@ricky0123/vad-web` (Silero in ONNX, as drums uses) for hands-free: megabytes of WASM and model assets to serve for a mode that is not the default; a loudness gate is enough next to push to talk, and the gate can be swapped behind the same interface.
 * @rejected MediaRecorder: it can't give the level meter or a pre-roll, and its webm chunks can't be cut where speech starts.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { HANDS_FREE, SpeechGate } from './speech-gate';
import type { GateTuning } from './speech-gate';
import { downsample, encodeWav, rms, SAMPLE_RATE } from './wav';

/** How an utterance is cut: by the user holding the talk control, or by voice activity. */
export type Capture = 'held' | 'voice';

export type ListenerState = 'off' | 'starting' | 'idle' | 'hearing' | 'transcribing';

/** Utterances shorter than this are coughs and clicks: not sent. */
export const MIN_UTTERANCE_MS = 400;
/** A held capture keeps recording this long after letting go. */
export const RELEASE_TAIL_MS = 200;
/** Audio kept from before hands-free speech was detected. */
export const PRE_ROLL_MS = 400;

/** An open microphone handing over frames of mono samples. */
export interface OpenMic {
  readonly sampleRate: number;
  close(): void;
}

/** Where frames come from: the browser's microphone, or a test's. */
export interface MicSource {
  /** Opens the microphone; rejects when it is blocked or missing. */
  open(onFrame: (samples: Float32Array) => void): Promise<OpenMic>;
}

export interface ListenerEvents {
  utterance(text: string): void;
  /** The microphone could not be opened (denied, missing, not a secure page). */
  blocked(message: string): void;
  error(message: string): void;
}

export interface ListenerDeps {
  readonly mic: MicSource;
  readonly transcribe: (audio: Blob) => Promise<{ readonly text: string }>;
  readonly gate?: GateTuning;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/** The microphone turned into utterances (one per session; restartable). */
export class VoiceListener {
  private readonly stateSignal = signal<ListenerState>('off');
  private readonly levelSignal = signal(0);
  private capture: Capture = 'held';
  private mic: OpenMic | undefined;
  private gate: SpeechGate;
  /** The utterance being recorded; undefined when not recording. */
  private recording: Float32Array[] | undefined;
  private preRoll: Float32Array[] = [];
  private held = false;
  private paused = false;
  private tail: unknown;
  private pending = 0;
  private queue: Promise<void> = Promise.resolve();
  /** Bumped by stop, so a late transcript or a slow start is dropped. */
  private session = 0;

  constructor(
    private readonly events: ListenerEvents,
    private readonly deps: ListenerDeps,
  ) {
    this.gate = new SpeechGate(deps.gate ?? HANDS_FREE);
  }

  public get state(): ReadonlySignal<ListenerState> {
    return this.stateSignal;
  }

  /** The mic's loudness now, 0…1, for the level meter. */
  public get level(): ReadonlySignal<number> {
    return this.levelSignal;
  }

  public async start(capture: Capture): Promise<void> {
    if (this.stateSignal.value !== 'off') {
      return;
    }
    const mine = ++this.session;
    this.capture = capture;
    this.stateSignal.value = 'starting';
    try {
      const mic = await this.deps.mic.open(samples => this.frame(samples, mine));
      if (mine !== this.session) {
        mic.close();
        return;
      }
      this.mic = mic;
      this.settle();
    } catch (error) {
      if (mine !== this.session) {
        return;
      }
      this.stateSignal.value = 'off';
      this.events.blocked(error instanceof Error && error.name === 'NotAllowedError'
        ? 'The microphone is blocked. Allow it for this page in the browser\'s site settings.'
        : `The microphone could not be opened${error instanceof Error ? `: ${error.message}` : ''}.`);
    }
  }

  public stop(): void {
    this.session++;
    this.clearTail();
    this.mic?.close();
    this.mic = undefined;
    this.recording = undefined;
    this.preRoll = [];
    this.held = false;
    this.paused = false;
    this.pending = 0;
    this.queue = Promise.resolve();
    this.gate.reset();
    this.levelSignal.value = 0;
    this.stateSignal.value = 'off';
  }

  /** Cut utterances the other way from now on; a held utterance going on is dropped. */
  public setCapture(capture: Capture): void {
    if (capture === this.capture) {
      return;
    }
    this.capture = capture;
    this.clearTail();
    this.recording = undefined;
    this.held = false;
    this.gate.reset();
    this.settle();
  }

  /** Hands-free: stop hearing for a while (a reply is read aloud). */
  public pause(): void {
    this.paused = true;
    if (this.capture === 'voice') {
      this.recording = undefined;
      this.gate.reset();
      this.settle();
    }
  }

  public resume(): void {
    this.paused = false;
    this.preRoll = [];
  }

  /** Held: start recording an utterance; during the tail of the last one, that one goes on. */
  public begin(): void {
    if (this.capture !== 'held' || this.mic === undefined || this.held) {
      return;
    }
    this.held = true;
    if (this.tail !== undefined) {
      this.clearTail();
    } else {
      this.recording = [];
    }
    this.settle();
  }

  /** Held: the utterance is over; it records a short tail, then is sent. `cancel` drops it. */
  public end(cancel = false): void {
    if (!this.held) {
      return;
    }
    this.held = false;
    if (cancel) {
      this.recording = undefined;
      this.settle();
      return;
    }
    const mine = this.session;
    this.tail = (this.deps.setTimer ?? setTimeout)(() => {
      this.tail = undefined;
      if (mine === this.session) {
        this.finish(mine);
      }
    }, RELEASE_TAIL_MS);
    this.settle();
  }

  private frame(samples: Float32Array, mine: number): void {
    if (mine !== this.session || this.mic === undefined) {
      return;
    }
    const level = rms(samples);
    // Speech sits around 0.02–0.2 RMS: scaled so a normal voice fills most of the meter.
    this.levelSignal.value = Math.min(1, Math.sqrt(level) * 2.2);
    const copy = new Float32Array(samples);
    const ms = (samples.length / this.mic.sampleRate) * 1000;
    if (this.capture === 'held') {
      this.recording?.push(copy);
      return;
    }
    if (this.paused) {
      return;
    }
    if (this.recording !== undefined) {
      this.recording.push(copy);
    } else {
      this.preRoll.push(copy);
      const keep = Math.ceil(PRE_ROLL_MS / Math.max(1, ms));
      if (this.preRoll.length > keep) {
        this.preRoll.splice(0, this.preRoll.length - keep);
      }
    }
    const cut = this.gate.feed(level, ms);
    if (cut === 'start') {
      this.recording = this.preRoll;
      this.preRoll = [];
      this.settle();
    } else if (cut === 'end') {
      this.finish(mine);
    }
  }

  /** The recorded utterance goes to speech to text, unless too short. */
  private finish(mine: number): void {
    const chunks = this.recording ?? [];
    this.recording = undefined;
    const rate = this.mic?.sampleRate ?? SAMPLE_RATE;
    const all = new Float32Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let at = 0;
    for (const chunk of chunks) {
      all.set(chunk, at);
      at += chunk.length;
    }
    if (all.length < (MIN_UTTERANCE_MS / 1000) * rate) {
      this.settle();
      return;
    }
    this.pending++;
    const request = this.deps.transcribe(encodeWav(downsample(all, rate))).then(
      response => response.text.trim(),
      () => {
        if (mine === this.session) {
          this.events.error('Speech to text could not transcribe that.');
        }
        return '';
      },
    );
    this.queue = this.queue.then(async () => {
      const text = await request;
      if (mine !== this.session) {
        return;
      }
      this.pending--;
      this.settle();
      if (text !== '') {
        this.events.utterance(text);
      }
    });
    this.settle();
  }

  private clearTail(): void {
    if (this.tail !== undefined) {
      (this.deps.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.tail);
      this.tail = undefined;
    }
  }

  private settle(): void {
    if (this.mic === undefined) {
      return;
    }
    const recording = this.held || (this.capture === 'voice' && this.recording !== undefined);
    this.stateSignal.value = recording ? 'hearing' : this.pending > 0 || this.tail !== undefined ? 'transcribing' : 'idle';
  }
}

/** Frames handed over at once: small, so little is lost when the user lets go. */
const FRAME = 1024;

/** The browser's microphone through an AudioContext. Call `open` within the user's tap (iOS). */
export const browserMic: MicSource = {
  async open(onFrame) {
    // Made before the first await, within the user's tap, so iOS lets it run.
    const context = new AudioContext();
    void context.resume();
    try {
      if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
        throw new Error('this page can\'t use a microphone (it needs https or localhost)');
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      const source = new MediaStreamAudioSourceNode(context, { mediaStream: stream });
      const node = context.createScriptProcessor(FRAME, 1, 1);
      node.onaudioprocess = event => onFrame(event.inputBuffer.getChannelData(0));
      source.connect(node);
      // A ScriptProcessor runs only when connected; it writes nothing, so this is silent.
      node.connect(context.destination);
      return {
        sampleRate: context.sampleRate,
        close: () => {
          node.onaudioprocess = null;
          source.disconnect();
          node.disconnect();
          stream.getTracks().forEach(track => track.stop());
          void context.close();
        },
      };
    } catch (error) {
      void context.close();
      throw error;
    }
  },
};
