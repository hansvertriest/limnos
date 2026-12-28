import { describe, expect, it } from 'vitest';
import { SpeechGate } from './speech-gate';
import { VoiceListener } from './voice-listener';
import type { ListenerEvents, MicSource } from './voice-listener';
import { downsample, encodeWav, rms } from './wav';

const RATE = 16_000;
/** 1024 samples of `level` loudness: 64 ms at 16 kHz. */
const frame = (level: number): Float32Array => new Float32Array(1024).fill(level);

class FakeMic implements MicSource {
  public onFrame: ((samples: Float32Array) => void) | undefined;
  public closed = 0;
  public refuse: Error | undefined;

  public open(onFrame: (samples: Float32Array) => void): Promise<{ sampleRate: number; close(): void }> {
    if (this.refuse !== undefined) {
      return Promise.reject(this.refuse);
    }
    this.onFrame = onFrame;
    return Promise.resolve({ sampleRate: RATE, close: () => void this.closed++ });
  }

  public feed(level: number, frames: number): void {
    for (let i = 0; i < frames; i++) {
      this.onFrame?.(frame(level));
    }
  }
}

function setup() {
  const mic = new FakeMic();
  const heard: string[] = [];
  const blocked: string[] = [];
  const sent: Blob[] = [];
  let timer: (() => void) | undefined;
  const events: ListenerEvents = { utterance: text => heard.push(text), blocked: message => blocked.push(message), error: () => undefined };
  const listener = new VoiceListener(events, {
    mic,
    transcribe: audio => {
      sent.push(audio);
      return Promise.resolve({ text: ` said ${sent.length} ` });
    },
    setTimer: callback => {
      timer = callback;
      return 1;
    },
    clearTimer: () => {
      timer = undefined;
    },
  });
  return { mic, listener, heard, blocked, sent, fireTail: () => timer?.() };
}

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe('VoiceListener, held', () => {
  it('records between begin and end plus the tail, and delivers the transcript', async () => {
    const { mic, listener, heard, sent, fireTail } = setup();
    await listener.start('held');
    expect(listener.state.value).toBe('idle');
    mic.feed(0.1, 3);
    listener.begin();
    expect(listener.state.value).toBe('hearing');
    mic.feed(0.1, 10);
    expect(listener.level.value).toBeGreaterThan(0.5);
    listener.end();
    expect(listener.state.value).toBe('transcribing');
    mic.feed(0.1, 2);
    fireTail();
    await settle();
    expect(sent).toHaveLength(1);
    // 12 frames of 1024 samples as 16-bit WAV: 44 header bytes + 2 per sample.
    expect(sent[0]?.size).toBe(44 + 12 * 1024 * 2);
    expect(heard).toEqual(['said 1']);
    expect(listener.state.value).toBe('idle');
  });

  it('drops a blip, and a cancelled hold', async () => {
    const { mic, listener, sent, fireTail } = setup();
    await listener.start('held');
    listener.begin();
    mic.feed(0.1, 2);
    listener.end();
    fireTail();
    listener.begin();
    mic.feed(0.1, 20);
    listener.end(true);
    await settle();
    expect(sent).toHaveLength(0);
  });

  it('reports a blocked microphone', async () => {
    const { mic, listener, blocked } = setup();
    mic.refuse = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    await listener.start('held');
    expect(listener.state.value).toBe('off');
    expect(blocked[0]).toContain('blocked');
  });
});

describe('VoiceListener, hands-free', () => {
  it('cuts an utterance by loudness, with the pre-roll, and not while paused', async () => {
    const { mic, listener, heard, sent } = setup();
    await listener.start('voice');
    mic.feed(0.002, 20);
    mic.feed(0.1, 3);
    expect(listener.state.value).toBe('hearing');
    mic.feed(0.1, 10);
    mic.feed(0.002, 15);
    await settle();
    expect(sent).toHaveLength(1);
    expect(heard).toEqual(['said 1']);

    listener.pause();
    mic.feed(0.1, 20);
    mic.feed(0.002, 20);
    await settle();
    expect(sent).toHaveLength(1);
    listener.stop();
    expect(mic.closed).toBe(1);
    expect(listener.state.value).toBe('off');
  });
});

describe('SpeechGate', () => {
  it('ignores a click and follows the room\'s floor', () => {
    const gate = new SpeechGate({ minLevel: 0.01, overFloor: 3, startMs: 150, endMs: 300, maxMs: 1000 });
    expect(gate.feed(0.02, 50)).toBeNull();
    expect(gate.feed(0.2, 50)).toBeNull();
    expect(gate.feed(0.02, 50)).toBeNull();
    for (let i = 0; i < 20; i++) {
      gate.feed(0.02, 50);
    }
    // A room at 0.02 needs more than 0.06 to count as speech.
    expect(gate.threshold).toBeGreaterThan(0.05);
    expect([gate.feed(0.2, 50), gate.feed(0.2, 50), gate.feed(0.2, 50)]).toEqual([null, null, 'start']);
    expect([gate.feed(0.01, 100), gate.feed(0.01, 100), gate.feed(0.01, 100)]).toEqual([null, null, 'end']);
  });

  it('cuts an utterance that never goes quiet, and takes that level as the room', () => {
    const gate = new SpeechGate({ minLevel: 0.01, overFloor: 3, startMs: 100, endMs: 300, maxMs: 1000 });
    gate.feed(0.005, 100);
    expect(gate.feed(0.1, 100)).toBe('start');
    const cuts = Array.from({ length: 10 }, () => gate.feed(0.1, 100));
    expect(cuts.at(-1)).toBe('end');
    expect(gate.feed(0.1, 100)).toBeNull();
    expect(gate.feed(0.1, 100)).toBeNull();
  });
});

describe('wav', () => {
  it('encodes 16-bit mono PCM and downsamples by averaging', async () => {
    const wav = encodeWav(new Float32Array([0, 1, -1, 2]));
    const bytes = new DataView(await wav.arrayBuffer());
    expect(wav.type).toBe('audio/wav');
    expect(bytes.getUint32(24, true)).toBe(16_000);
    expect([bytes.getInt16(44, true), bytes.getInt16(46, true), bytes.getInt16(48, true), bytes.getInt16(50, true)]).toEqual([0, 32767, -32768, 32767]);
    expect(Array.from(downsample(new Float32Array([1, 3, 5, 7]), 32_000))).toEqual([2, 6]);
    expect(rms(new Float32Array([0.5, -0.5]))).toBe(0.5);
  });
});
