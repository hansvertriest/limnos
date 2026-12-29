/**
 * @mechanic speech-adapters
 * @responsibility Reach the configured speech services: transcribe a recording with a whisper.cpp server and synthesize a sentence with an OpenAI-compatible TTS server, each behind an interface.
 * @hides The request formats (whisper-server's multipart `POST /inference` with `response_format=json`, `temperature=0`, the language and `suppress_nst`; TTS's JSON `POST /v1/audio/speech` with model, voice, input and `mp3`), probing whether a service answers (any HTTP answer, cached 30 s, asked again after a failure), timeouts, dropping Whisper's non-speech tags (`[BLANK_AUDIO]`), and turning every failure into a SpeechError.
 * @interface Transcriber.available() / transcribe(audio, type, extension) → text; Synthesizer.available() / speak(text, signal?) → { audio, contentType }; WhisperTranscriber and OpenAiTtsSynthesizer implement them from speech-settings.
 * @dependsOn speech-settings
 * @rejected A cloud STT/TTS default: the voice of a local review tool stays on services the user runs.
 */
/**
 * @entity speech-settings
 * @holds How the UI server reaches speech services: the speech-to-text (whisper.cpp `whisper-server`) URL and the language it listens for, the text-to-speech (OpenAI-compatible `/v1/audio/speech`) URL, model and voice, and the spoken rundown: on (the default) or off, and its model (Haiku by default).
 * @invariant Each speech service is optional and offered only when its URL is set; nothing is hardcoded and nothing goes to a cloud service unless its URL points there.
 * @invariant The spoken rundown goes only to the Claude backend the Review Buddy already uses, with nothing the buddy didn't already see; with it off the voice reads replies literally.
 */
export interface SpeechSettings {
  /** A whisper.cpp `whisper-server`, e.g. `http://127.0.0.1:8080`. */
  readonly whisperUrl?: string;
  /** What to listen for: a code such as `en` or `nl`, or `auto` (the default) to detect it. */
  readonly language?: string;
  /** An OpenAI-compatible TTS server (Kokoro-FastAPI, a Piper wrapper), e.g. `http://127.0.0.1:8880`. */
  readonly ttsUrl?: string;
  /** Defaults to `kokoro`. */
  readonly ttsModel?: string;
  /** Defaults to `af_heart`. */
  readonly ttsVoice?: string;
  /** Say each long buddy reply as a short spoken rundown; on unless `false`. */
  readonly rundown?: boolean;
  /** The model that writes the rundown; defaults to `haiku`. */
  readonly rundownModel?: string;
}

/** A speech service failed (unreachable, a bad answer); the route answers 502 and logs the message. */
export class SpeechError extends Error {}

/** Speech to text (an Adapter over one service). */
export interface Transcriber {
  /** Whether the service answers now; cached briefly. */
  available(): Promise<boolean>;
  /** What `audio` (of content type `type`, named with `extension`) says; '' for nothing heard. Throws a {@link SpeechError}. */
  transcribe(audio: Uint8Array, type: string, extension: string): Promise<string>;
}

/** Text to speech (an Adapter over one service). */
export interface Synthesizer {
  available(): Promise<boolean>;
  /** `text` as audio. `signal` aborts the request (the browser went away). Throws a {@link SpeechError}. */
  speak(text: string, signal?: AbortSignal): Promise<{ readonly audio: Uint8Array; readonly contentType: string }>;
}

/** The part of `fetch` the adapters use, so tests can stand in for the services. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Shared by both adapters: is the service up, asked at most once per `cacheMs`. */
export class ServiceProbe {
  private probed: { readonly at: number; readonly result: Promise<boolean> } | undefined;

  constructor(
    private readonly base: string,
    private readonly fetcher: Fetch,
    private readonly cacheMs: number,
    private readonly timeoutMs: number,
    private readonly now: () => number,
  ) {}

  public available(): Promise<boolean> {
    if (this.probed === undefined || this.now() - this.probed.at >= this.cacheMs) {
      this.probed = { at: this.now(), result: this.probe() };
    }
    return this.probed.result;
  }

  /** It failed a moment ago: ask again next time. */
  public forget(): void {
    this.probed = undefined;
  }

  /** Any HTTP answer counts: servers differ in what they serve on `/`, and a proxy may answer 404. */
  private async probe(): Promise<boolean> {
    try {
      const response = await this.fetcher(this.base, { signal: AbortSignal.timeout(this.timeoutMs) });
      await response.body?.cancel();
      return true;
    } catch {
      return false;
    }
  }
}

/** `url` with one trailing slash, so `new URL('inference', base)` lands under it. */
export function baseUrl(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}
