import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_SPEAK_CHARS, routes } from '../../contract/ui-api-contract.js';
import { SpeechHttpApi } from './speech-http-api.js';
import { SpeechError } from './speech-services.js';
import type { Synthesizer, Transcriber } from './speech-services.js';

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
    expect(await (await fetch(`${base}${routes.speech()}`)).json()).toEqual({ transcribe: true, speak: false });
    transcriber.up = false;
    expect(await (await fetch(`${base}${routes.speech()}`)).json()).toEqual({ transcribe: false, speak: false });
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
    const base = await serve(new SpeechHttpApi(transcriber, undefined, message => logged.push(message)));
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
});
