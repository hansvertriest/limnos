/** @mechanic speech-adapters */
import { baseUrl, ServiceProbe, SpeechError } from './speech-services.js';
import type { Fetch, Synthesizer } from './speech-services.js';

export interface TtsOptions {
  readonly url: string;
  readonly model?: string;
  readonly voice?: string;
  readonly fetch?: Fetch;
  readonly cacheMs?: number;
  readonly probeTimeoutMs?: number;
  readonly speakTimeoutMs?: number;
  readonly now?: () => number;
}

/** Kokoro-FastAPI's model and a voice it ships. */
export const DEFAULT_TTS_MODEL = 'kokoro';
export const DEFAULT_TTS_VOICE = 'af_heart';

/** Text to speech through an OpenAI-compatible server (Kokoro-FastAPI, a Piper wrapper). */
export class OpenAiTtsSynthesizer implements Synthesizer {
  private readonly base: string;
  private readonly fetcher: Fetch;
  private readonly probe: ServiceProbe;

  constructor(private readonly options: TtsOptions) {
    this.base = baseUrl(options.url);
    this.fetcher = options.fetch ?? fetch;
    this.probe = new ServiceProbe(this.base, this.fetcher, options.cacheMs ?? 30_000, options.probeTimeoutMs ?? 2_000, options.now ?? Date.now);
  }

  public available(): Promise<boolean> {
    return this.probe.available();
  }

  public async speak(text: string, signal?: AbortSignal): Promise<{ readonly audio: Uint8Array; readonly contentType: string }> {
    // A local server speaks a sentence in a second or two; a cold model load takes longer.
    const timeout = AbortSignal.timeout(this.options.speakTimeoutMs ?? 60_000);
    let response: Response;
    try {
      response = await this.fetcher(new URL('v1/audio/speech', this.base).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.options.model ?? DEFAULT_TTS_MODEL, voice: this.options.voice ?? DEFAULT_TTS_VOICE, input: text, response_format: 'mp3' }),
        signal: signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      // Not when the asker went away: the service is fine.
      if (signal?.aborted !== true) {
        this.probe.forget();
      }
      throw new SpeechError(`The TTS server could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      throw new SpeechError(`The TTS server answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    }
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || 'audio/mpeg';
    if (!contentType.startsWith('audio/')) {
      throw new SpeechError(`The TTS server answered with ${contentType}, not audio: ${(await response.text()).slice(0, 200)}`);
    }
    let audio: Uint8Array;
    try {
      audio = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw new SpeechError(`The TTS server's answer broke off: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (audio.byteLength === 0) {
      throw new SpeechError('The TTS server answered with no audio.');
    }
    return { audio, contentType };
  }
}
