import { describe, expect, it } from 'vitest';
import { OpenAiTtsSynthesizer } from './openai-tts-synthesizer.js';
import { SpeechError } from './speech-services.js';
import { WhisperTranscriber } from './whisper-transcriber.js';

/** A fake service: records each request and answers with the next scripted response. */
class FakeFetch {
  public readonly requests: { url: string; init?: RequestInit }[] = [];
  public answers: (Response | Error)[] = [];

  public readonly fetch = (url: string, init?: RequestInit): Promise<Response> => {
    this.requests.push({ url, ...init !== undefined ? { init } : {} });
    const answer = this.answers.shift() ?? new Response('up');
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
}

describe('WhisperTranscriber', () => {
  it('posts the recording as multipart to /inference with the language, and returns the text', async () => {
    const fake = new FakeFetch();
    fake.answers = [Response.json({ text: '  Why does this round twice?  ' })];
    const whisper = new WhisperTranscriber({ url: 'https://whisper.test:8448', language: 'en', fetch: fake.fetch });
    expect(await whisper.transcribe(new Uint8Array([1, 2, 3]), 'audio/wav', 'wav')).toBe('Why does this round twice?');
    const [request] = fake.requests;
    expect(request?.url).toBe('https://whisper.test:8448/inference');
    expect(request?.init?.method).toBe('POST');
    const form = request?.init?.body as FormData;
    expect(form.get('language')).toBe('en');
    expect(form.get('response_format')).toBe('json');
    expect(form.get('temperature')).toBe('0');
    expect(form.get('suppress_nst')).toBe('true');
    const file = form.get('file') as File;
    expect(file.name).toBe('speech.wav');
    expect(file.type).toBe('audio/wav');
    expect(file.size).toBe(3);
  });

  it('hears nothing in non-speech tags and defaults to auto-detecting the language', async () => {
    const fake = new FakeFetch();
    fake.answers = [Response.json({ text: ' [BLANK_AUDIO] (silence) ' })];
    const whisper = new WhisperTranscriber({ url: 'http://w/', fetch: fake.fetch });
    expect(await whisper.transcribe(new Uint8Array([1]), 'audio/webm', 'webm')).toBe('');
    expect((fake.requests[0]?.init?.body as FormData).get('language')).toBe('auto');
  });

  it('turns failures into SpeechErrors', async () => {
    const fake = new FakeFetch();
    fake.answers = [new Response('boom', { status: 500 }), new Response('not json'), Response.json({ error: 'bad audio' }), new Error('ECONNREFUSED')];
    const whisper = new WhisperTranscriber({ url: 'http://w', fetch: fake.fetch });
    const audio = new Uint8Array([1]);
    await expect(whisper.transcribe(audio, 'audio/wav', 'wav')).rejects.toThrow('Whisper answered 500: boom');
    await expect(whisper.transcribe(audio, 'audio/wav', 'wav')).rejects.toThrow('did not answer with JSON');
    await expect(whisper.transcribe(audio, 'audio/wav', 'wav')).rejects.toThrow('Whisper failed: bad audio');
    await expect(whisper.transcribe(audio, 'audio/wav', 'wav')).rejects.toBeInstanceOf(SpeechError);
  });

  it('probes once per cache window, and again after a failed transcription', async () => {
    const fake = new FakeFetch();
    let now = 0;
    const whisper = new WhisperTranscriber({ url: 'http://w', fetch: fake.fetch, now: () => now, cacheMs: 1000 });
    expect(await whisper.available()).toBe(true);
    expect(await whisper.available()).toBe(true);
    expect(fake.requests).toHaveLength(1);
    now = 1000;
    fake.answers = [new Error('down')];
    expect(await whisper.available()).toBe(false);
    fake.answers = [new Error('down')];
    await expect(whisper.transcribe(new Uint8Array([1]), 'audio/wav', 'wav')).rejects.toThrow('could not be reached');
    expect(await whisper.available()).toBe(true);
    expect(fake.requests.map(r => r.url)).toEqual(['http://w/', 'http://w/', 'http://w/inference', 'http://w/']);
  });
});

describe('OpenAiTtsSynthesizer', () => {
  it('posts the text as JSON to /v1/audio/speech and returns the audio', async () => {
    const fake = new FakeFetch();
    fake.answers = [new Response(new Uint8Array([9, 9]), { headers: { 'content-type': 'audio/mpeg; charset=binary' } })];
    const tts = new OpenAiTtsSynthesizer({ url: 'http://127.0.0.1:8880', fetch: fake.fetch });
    const spoken = await tts.speak('Proposed a fix.');
    expect(spoken).toEqual({ audio: new Uint8Array([9, 9]), contentType: 'audio/mpeg' });
    expect(fake.requests[0]?.url).toBe('http://127.0.0.1:8880/v1/audio/speech');
    expect(JSON.parse(fake.requests[0]?.init?.body as string)).toEqual({ model: 'kokoro', voice: 'af_heart', input: 'Proposed a fix.', response_format: 'mp3' });
  });

  it('uses the configured model and voice', async () => {
    const fake = new FakeFetch();
    fake.answers = [new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/wav' } })];
    await new OpenAiTtsSynthesizer({ url: 'http://t', model: 'piper', voice: 'nl', fetch: fake.fetch }).speak('Hoi.');
    expect(JSON.parse(fake.requests[0]?.init?.body as string)).toMatchObject({ model: 'piper', voice: 'nl' });
  });

  it('refuses an error, a non-audio answer and no audio', async () => {
    const fake = new FakeFetch();
    fake.answers = [
      new Response('nope', { status: 422 }),
      new Response('<html>', { headers: { 'content-type': 'text/html' } }),
      new Response(new Uint8Array([]), { headers: { 'content-type': 'audio/mpeg' } }),
    ];
    const tts = new OpenAiTtsSynthesizer({ url: 'http://t', fetch: fake.fetch });
    await expect(tts.speak('a')).rejects.toThrow('answered 422: nope');
    await expect(tts.speak('a')).rejects.toThrow('text/html, not audio');
    await expect(tts.speak('a')).rejects.toThrow('no audio');
  });
});
