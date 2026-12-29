import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_RUNDOWN_CHARS, MAX_SPEAK_CHARS, routes } from '../../contract/ui-api-contract.js';
import { SpeechHttpApi } from './speech-http-api.js';
import { SpeechError } from './speech-services.js';
import type { Synthesizer, Transcriber } from './speech-services.js';
import { RundownError } from './spoken-rundown.js';
import type { RundownRequest, SpokenRundown } from './spoken-rundown.js';

class FakeTranscriber implements Transcriber {
  public up = true;
  public fail = false;
  public readonly heard: { bytes: number; type: string; extension: string }[] = [];

  public available(): Promise<boolean> {
    return Promise.resolve(this.up);
  }

  public transcribe(audio: Uint8Array, type: string, extension: string): Promise<string> {
    this.heard.push({ bytes: audio.byteLength, type, extension });
    return this.fail ? Promise.reject(new SpeechError('whisper down')) : Promise.resolve('log it');
  }
}

class FakeSynthesizer implements Synthesizer {
  public up = true;
  public readonly said: string[] = [];

  public available(): Promise<boolean> {
    return Promise.resolve(this.up);
  }

  public speak(text: string): Promise<{ audio: Uint8Array; contentType: string }> {
    this.said.push(text);
    return Promise.resolve({ audio: new Uint8Array([7, 7, 7]), contentType: 'audio/mpeg' });
  }
}

/** A stand-in for the model: says `chunks`, then fails when `failAfter` is set; records what it was asked and whether it was aborted. */
class FakeRundown implements SpokenRundown {
  public up = true;
  public chunks = ['I found one real problem. ', 'Should I propose a fix?'];
  public failAfter: number | undefined;
  public hang = false;
  public readonly asked: RundownRequest[] = [];
  public aborted = false;

  public available(): Promise<boolean> {
    return Promise.resolve(this.up);
  }

  public async *rundown(request: RundownRequest, signal: AbortSignal): AsyncIterable<string> {
    this.asked.push(request);
    signal.addEventListener('abort', () => {
      this.aborted = true;
    });
    for (const [index, chunk] of this.chunks.entries()) {
      if (index === this.failAfter) {
        throw new RundownError('model down');
      }
      yield chunk;
    }
    if (this.failAfter === this.chunks.length) {
      throw new RundownError('model down');
    }
    while (this.hang && !signal.aborted) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
}

let server: Server | undefined;
const logged: string[] = [];

async function serve(api: SpeechHttpApi): Promise<string> {
  server = createServer((request, response) => {
    void api.handle(request, response, new URL(request.url ?? '/', 'http://x')).then(handled => {
      if (!handled) {
        response.writeHead(404).end();
      }
    });
  });
  await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`;
}

afterEach(async () => {
  await new Promise<void>(resolve => server?.close(() => resolve()) ?? resolve());
  server = undefined;
  logged.length = 0;
});

describe('speech routes', () => {
  it('reports which services are on offer', async () => {
    const transcriber = new FakeTranscriber();
    const base = await serve(new SpeechHttpApi(transcriber, undefined));
    expect(await (await fetch(`${base}${routes.speech()}`)).json()).toEqual({ transcribe: true, speak: false, rundown: false });
    transcriber.up = false;
    expect(await (await fetch(`${base}${routes.speech()}`)).json()).toEqual({ transcribe: false, speak: false, rundown: false });
  });

  it('transcribes a recording sent as the body', async () => {
    const transcriber = new FakeTranscriber();
    const base = await serve(new SpeechHttpApi(transcriber, undefined));
    const response = await fetch(`${base}${routes.speechTranscribe()}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(10) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: 'log it' });
    expect(transcriber.heard).toEqual([{ bytes: 10, type: 'audio/wav', extension: 'wav' }]);
  });

  it('refuses what it cannot transcribe', async () => {
    const transcriber = new FakeTranscriber();
    const base = await serve(new SpeechHttpApi(transcriber, undefined, undefined, message => logged.push(message)));
    const post = (type: string, body: Uint8Array) => fetch(`${base}${routes.speechTranscribe()}`, { method: 'POST', headers: { 'content-type': type }, body });
    expect((await post('text/plain', new Uint8Array(4))).status).toBe(415);
    expect((await post('audio/wav', new Uint8Array(0))).status).toBe(400);
    transcriber.fail = true;
    expect((await post('audio/wav', new Uint8Array(4))).status).toBe(502);
    expect(logged).toEqual(['whisper down']);
    transcriber.up = false;
    expect((await post('audio/wav', new Uint8Array(4))).status).toBe(503);
    expect((await fetch(`${base}${routes.speechTranscribe()}`)).status).toBe(405);
  });

  it('answers 503 for transcription and speech that are not configured', async () => {
    const base = await serve(new SpeechHttpApi(undefined, undefined));
    const transcribe = await fetch(`${base}${routes.speechTranscribe()}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(4) });
    expect(transcribe.status).toBe(503);
    expect((await transcribe.json() as { message: string }).message).toContain('--whisper-url');
    const speak = await fetch(`${base}${routes.speechSpeak()}`, { method: 'POST', body: JSON.stringify({ text: 'hi' }) });
    expect(speak.status).toBe(503);
  });

  it('speaks text as audio bytes', async () => {
    const synthesizer = new FakeSynthesizer();
    const base = await serve(new SpeechHttpApi(undefined, synthesizer));
    const response = await fetch(`${base}${routes.speechSpeak()}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: ' Proposed a fix. ' }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([7, 7, 7]));
    expect(synthesizer.said).toEqual(['Proposed a fix.']);
  });

  it('refuses a bad speak body', async () => {
    const base = await serve(new SpeechHttpApi(undefined, new FakeSynthesizer()));
    const speak = (body: string) => fetch(`${base}${routes.speechSpeak()}`, { method: 'POST', body });
    expect((await speak('not json')).status).toBe(400);
    expect((await speak(JSON.stringify({ text: '   ' }))).status).toBe(400);
    expect((await speak(JSON.stringify({ text: 'x'.repeat(MAX_SPEAK_CHARS + 1) }))).status).toBe(400);
  });

  describe('rundown', () => {
    const post = (base: string, body: unknown) => fetch(`${base}${routes.speechRundown()}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    it('offers a rundown only with a voice to say it', async () => {
      const rundown = new FakeRundown();
      const status = async (api: SpeechHttpApi) => await (await fetch(`${await serve(api)}${routes.speech()}`)).json();
      expect(await status(new SpeechHttpApi(undefined, new FakeSynthesizer(), rundown))).toEqual({ transcribe: false, speak: true, rundown: true });
      await new Promise<void>(resolve => server?.close(() => resolve()));
      expect(await status(new SpeechHttpApi(undefined, undefined, rundown))).toEqual({ transcribe: false, speak: false, rundown: false });
      await new Promise<void>(resolve => server?.close(() => resolve()));
      rundown.up = false;
      expect(await status(new SpeechHttpApi(undefined, new FakeSynthesizer(), rundown))).toEqual({ transcribe: false, speak: true, rundown: false });
    });

    it('streams the rundown as plain text, with what the reply answers', async () => {
      const rundown = new FakeRundown();
      const base = await serve(new SpeechHttpApi(undefined, new FakeSynthesizer(), rundown));
      const response = await post(base, { reply: '## Findings\n- a\n- b', asked: 'Is this safe?', earlier: 'Let me look.' });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await response.text()).toBe('I found one real problem. Should I propose a fix?');
      expect(rundown.asked).toEqual([{ reply: '## Findings\n- a\n- b', asked: 'Is this safe?', earlier: 'Let me look.' }]);
    });

    it('answers 503 when rundowns are off or not available', async () => {
      const off = await serve(new SpeechHttpApi(undefined, new FakeSynthesizer(), undefined));
      expect((await post(off, { reply: 'Hi.' })).status).toBe(503);
      await new Promise<void>(resolve => server?.close(() => resolve()));
      const rundown = new FakeRundown();
      rundown.up = false;
      const down = await serve(new SpeechHttpApi(undefined, new FakeSynthesizer(), rundown));
      expect((await post(down, { reply: 'Hi.' })).status).toBe(503);
      expect(rundown.asked).toEqual([]);
    });

    it('refuses a bad rundown body', async () => {
      const base = await serve(new SpeechHttpApi(undefined, new FakeSynthesizer(), new FakeRundown()));
      expect((await post(base, 'not an object')).status).toBe(400);
      expect((await post(base, { reply: '  ' })).status).toBe(400);
      expect((await post(base, { reply: 'x', asked: 3 })).status).toBe(400);
      expect((await post(base, { reply: 'x'.repeat(MAX_RUNDOWN_CHARS + 1) })).status).toBe(400);
    });

    it('answers 502 when the model fails before any text, and logs why', async () => {
      const rundown = new FakeRundown();
      rundown.failAfter = 0;
      const base = await serve(new SpeechHttpApi(undefined, new FakeSynthesizer(), rundown, message => logged.push(message)));
      const response = await post(base, { reply: 'A long reply.' });
      expect(response.status).toBe(502);
      expect(logged).toEqual(['model down']);
    });

    it('cuts the stream when the model fails part way, so the browser sees a failure', async () => {
      const rundown = new FakeRundown();
      rundown.failAfter = 1;
      const base = await serve(new SpeechHttpApi(undefined, new FakeSynthesizer(), rundown, message => logged.push(message)));
      await expect((async () => await (await post(base, { reply: 'A long reply.' })).text())()).rejects.toThrow();
      expect(logged).toEqual(['model down']);
    });

    it('stops the model when the browser drops the request', async () => {
      const rundown = new FakeRundown();
      rundown.hang = true;
      const base = await serve(new SpeechHttpApi(undefined, new FakeSynthesizer(), rundown));
      const drop = new AbortController();
      const response = await fetch(`${base}${routes.speechRundown()}`, { method: 'POST', body: JSON.stringify({ reply: 'A long reply.' }), signal: drop.signal });
      const reader = response.body?.getReader();
      await reader?.read();
      drop.abort();
      await expect.poll(() => rundown.aborted).toBe(true);
    });
  });
});
