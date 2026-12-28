/** @mechanic speech-adapters */
import { baseUrl, ServiceProbe, SpeechError } from './speech-services.js';
import type { Fetch, Transcriber } from './speech-services.js';

export interface WhisperOptions {
  readonly url: string;
  readonly language?: string;
  readonly fetch?: Fetch;
  readonly cacheMs?: number;
  readonly probeTimeoutMs?: number;
  readonly transcribeTimeoutMs?: number;
  readonly now?: () => number;
}

/** Whisper's non-speech tags, as `[BLANK_AUDIO]` or `(silence)`: a transcript of only these heard nothing. */
const ONLY_TAGS = /^(?:\s*(?:\[[^\]]*\]|\([^)]*\)))*\s*$/;

/** Speech to text through a whisper.cpp `whisper-server`. */
export class WhisperTranscriber implements Transcriber {
  private readonly base: string;
  private readonly fetcher: Fetch;
  private readonly probe: ServiceProbe;

  constructor(private readonly options: WhisperOptions) {
    this.base = baseUrl(options.url);
    this.fetcher = options.fetch ?? fetch;
    this.probe = new ServiceProbe(this.base, this.fetcher, options.cacheMs ?? 30_000, options.probeTimeoutMs ?? 2_000, options.now ?? Date.now);
  }

  public available(): Promise<boolean> {
    return this.probe.available();
  }

  public async transcribe(audio: Uint8Array, type: string, extension: string): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type }), `speech.${extension}`);
    form.append('response_format', 'json');
    form.append('temperature', '0');
    // whisper-server listens for English unless told otherwise.
    form.append('language', this.options.language ?? 'auto');
    // Keeps it from writing out non-speech, as `[BLANK_AUDIO]`.
    form.append('suppress_nst', 'true');
    let response: Response;
    try {
      response = await this.fetcher(new URL('inference', this.base).toString(), {
        method: 'POST', body: form, signal: AbortSignal.timeout(this.options.transcribeTimeoutMs ?? 120_000),
      });
    } catch (error) {
      this.probe.forget();
      throw new SpeechError(`Whisper could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
    const body = await response.text();
    if (!response.ok) {
      throw new SpeechError(`Whisper answered ${response.status}: ${body.slice(0, 200)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new SpeechError('Whisper did not answer with JSON.');
    }
    const { text, error } = (parsed ?? {}) as { text?: unknown; error?: unknown };
    if (typeof text !== 'string') {
      throw new SpeechError(typeof error === 'string' ? `Whisper failed: ${error}` : 'Whisper answered without text.');
    }
    return ONLY_TAGS.test(text) ? '' : text.trim();
  }
}
