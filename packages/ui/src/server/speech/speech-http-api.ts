/**
 * @mechanic speech-http-api
 * @responsibility Serve the browser's voice: say which speech services are on offer, transcribe an uploaded recording, synthesize a sentence and stream a reply's spoken rundown, through the speech adapters and spoken-rundown.
 * @hides The four routes under `/api/speech`, the body limits (a recording up to MAX_SPEECH_BYTES, text up to MAX_SPEAK_CHARS, a reply up to MAX_RUNDOWN_CHARS), which content types count as a recording, answering 503 when a service is not configured or doesn't answer, 502 when it failed (the reason is logged, not sent), and aborting synthesis or a rundown when the browser drops the request (Stop).
 * @interface handle(request, response, url) → whether it was a speech route. GET speech → SpeechStatus (with `rundown`); POST speech/transcribe (raw audio body) → TranscriptionResult; POST speech/speak {text} → audio bytes; POST speech/rundown {reply, asked?, earlier?} → the rundown streamed as text/plain chunks (503 when spoken-rundown is not available).
 * @dependsOn speech-adapters, spoken-rundown, ui-api-contract
 * @rejected The routes in ui-http-api: its routes answer JSON only, and speech answers audio, takes a raw body and streams text.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { MAX_RUNDOWN_CHARS, MAX_SPEAK_CHARS, MAX_SPEECH_BYTES, routes, SPEECH_AUDIO_TYPES } from '../../contract/ui-api-contract.js';
import type { SpeechStatus, TranscriptionResult } from '../../contract/ui-api-contract.js';
import { SpeechError } from './speech-services.js';
import type { Synthesizer, Transcriber } from './speech-services.js';
import { RundownError } from './spoken-rundown.js';
import type { RundownRequest, SpokenRundown } from './spoken-rundown.js';

const NO_TRANSCRIBER = 'Speech to text is not available: no Whisper server is configured (`limnos ui --whisper-url`), or it does not answer.';
const NO_RUNDOWN = 'Spoken rundowns are not available: they are off (`limnos ui --no-rundown`), there is no TTS server, or the model failed a moment ago.';
const NO_SYNTHESIZER = 'Reading aloud is not available: no TTS server is configured (`limnos ui --tts-url`), or it does not answer.';

class TooLarge extends Error {}

/** The speech routes (Adapter between HTTP and the speech adapters). Either service may be missing. */
export class SpeechHttpApi {
  constructor(
    private readonly transcriber: Transcriber | undefined,
    private readonly synthesizer: Synthesizer | undefined,
    private readonly rundowns: SpokenRundown | undefined = undefined,
    private readonly log: (message: string) => void = message => console.error(`limnos ui: ${message}`),
  ) {}

  public async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    if (path === routes.speech()) {
      if (request.method !== 'GET') {
        json(response, 405, { message: `${request.method ?? '?'} is not allowed on ${path}` });
      } else {
        json(response, 200, await this.status());
      }
      return true;
    }
    if (path === routes.speechTranscribe() || path === routes.speechSpeak() || path === routes.speechRundown()) {
      if (request.method !== 'POST') {
        request.resume();
        json(response, 405, { message: `${request.method ?? '?'} is not allowed on ${path}` });
      } else if (path === routes.speechTranscribe()) {
        await this.transcribe(request, response);
      } else if (path === routes.speechRundown()) {
        await this.rundown(request, response);
      } else {
        await this.speak(request, response);
      }
      return true;
    }
    return false;
  }

  private async status(): Promise<SpeechStatus> {
    const [transcribe, speak, rundown] = await Promise.all([this.transcriber?.available() ?? false, this.synthesizer?.available() ?? false, this.rundowns?.available() ?? false]);
    // A rundown is only ever spoken: without a voice to read it there is none to offer.
    return { transcribe, speak, rundown: speak && rundown };
  }

  private async rundown(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body: RundownRequest;
    try {
      body = rundownBody(JSON.parse((await readBody(request, MAX_RUNDOWN_CHARS * 3 * 6 + 1024)).toString('utf8')));
    } catch (error) {
      json(response, error instanceof TooLarge ? 413 : 400, { message: `Send the reply as {"reply": "…", "asked"?: "…", "earlier"?: "…"}, each at most ${MAX_RUNDOWN_CHARS} characters.` });
      return;
    }
    if (body.reply.trim() === '') {
      json(response, 400, { message: 'There is no reply to say.' });
      return;
    }
    if (this.rundowns === undefined || !await this.rundowns.available() || this.synthesizer === undefined) {
      json(response, 503, { message: NO_RUNDOWN });
      return;
    }
    // Stop in the browser drops the request: the model call stops too.
    const gone = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) {
        gone.abort();
      }
    });
    try {
      for await (const chunk of this.rundowns.rundown(body, gone.signal)) {
        if (!response.headersSent) {
          response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          response.flushHeaders();
        }
        response.write(chunk);
      }
      if (!response.headersSent && !gone.signal.aborted) {
        throw new RundownError('the rundown gave no text');
      }
      response.end();
    } catch (error) {
      if (!(error instanceof RundownError)) {
        throw error;
      }
      if (!gone.signal.aborted) {
        this.log(error.message);
      }
      if (response.headersSent) {
        // Part of it streamed: cut the connection so the browser sees a failed rundown, not a short one.
        response.destroy();
        return;
      }
      json(response, 502, { message: 'The rundown could not be written.' });
    }
  }

  private async transcribe(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.transcriber === undefined || !await this.transcriber.available()) {
      request.resume();
      json(response, 503, { message: NO_TRANSCRIBER });
      return;
    }
    const type = (request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const extension = SPEECH_AUDIO_TYPES[type];
    if (extension === undefined) {
      request.resume();
      json(response, 415, { message: `\`${type || 'no content type'}\` is not a recording Limnos sends to speech to text` });
      return;
    }
    let audio: Buffer;
    try {
      audio = await readBody(request, MAX_SPEECH_BYTES);
    } catch (error) {
      if (error instanceof TooLarge) {
        json(response, 413, { message: 'That recording is too long.' });
        return;
      }
      throw error;
    }
    if (audio.byteLength === 0) {
      json(response, 400, { message: 'The recording is empty.' });
      return;
    }
    try {
      json(response, 200, { text: await this.transcriber.transcribe(new Uint8Array(audio), type, extension) } satisfies TranscriptionResult);
    } catch (error) {
      if (!(error instanceof SpeechError)) {
        throw error;
      }
      this.log(error.message);
      json(response, 502, { message: 'Whisper could not transcribe that.' });
    }
  }

  private async speak(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let text: string;
    try {
      // UTF-8 takes at most 4 bytes a character and a JSON escape 6, plus room for the wrapping.
      const parsed: unknown = JSON.parse((await readBody(request, MAX_SPEAK_CHARS * 6 + 1024)).toString('utf8'));
      const value = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['text'] : undefined;
      if (typeof value !== 'string' || value.length > MAX_SPEAK_CHARS) {
        throw new SyntaxError();
      }
      text = value.trim();
    } catch (error) {
      json(response, error instanceof TooLarge ? 413 : 400, { message: `Send the text to read aloud as {"text": "…"}, at most ${MAX_SPEAK_CHARS} characters.` });
      return;
    }
    if (text === '') {
      json(response, 400, { message: 'There is no text to read aloud.' });
      return;
    }
    if (this.synthesizer === undefined || !await this.synthesizer.available()) {
      json(response, 503, { message: NO_SYNTHESIZER });
      return;
    }
    // Stop in the browser drops the request: synthesis stops too, so it doesn't queue ahead of the next sentence.
    const gone = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) {
        gone.abort();
      }
    });
    try {
      const { audio, contentType } = await this.synthesizer.speak(text, gone.signal);
      response.writeHead(200, { 'content-type': contentType, 'content-length': audio.byteLength, 'cache-control': 'no-store' });
      response.end(audio);
    } catch (error) {
      if (!(error instanceof SpeechError)) {
        throw error;
      }
      if (!gone.signal.aborted) {
        this.log(error.message);
      }
      json(response, 502, { message: 'The TTS server could not read that aloud.' });
    }
  }
}

function rundownBody(parsed: unknown): RundownRequest {
  const fields = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {};
  const text = (name: string, required: boolean): string | undefined => {
    const value = fields[name];
    if (value === undefined && !required) {
      return undefined;
    }
    if (typeof value !== 'string' || value.length > MAX_RUNDOWN_CHARS) {
      throw new SyntaxError(name);
    }
    return value;
  };
  const asked = text('asked', false);
  const earlier = text('earlier', false);
  return { reply: text('reply', true) ?? '', ...asked !== undefined ? { asked } : {}, ...earlier !== undefined ? { earlier } : {} };
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) {
      request.resume();
      throw new TooLarge();
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function json(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.destroyed) {
    response.end();
    return;
  }
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  response.end(text);
}
