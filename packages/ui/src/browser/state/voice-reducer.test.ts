import { describe, expect, it } from 'vitest';
import { VOICE_LABEL, VoiceReducer, canSpeak, voiceHint, voicePhase, voiceProblem } from './voice-reducer';
import type { VoiceState } from './voice-state';

const reducer = new VoiceReducer();
const FULL = { transcribe: true, speak: true, rundown: false };

function state(overrides: Partial<VoiceState> = {}): VoiceState {
  return { ...reducer.initial('push-to-talk'), speech: FULL, session: 'on', ...overrides };
}

describe('voice-reducer phase', () => {
  it('names each state', () => {
    expect(voicePhase(state({ speech: null }), false)).toBe('unavailable');
    expect(voicePhase(state({ speech: { transcribe: false, speak: true, rundown: false } }), false)).toBe('unavailable');
    expect(voicePhase(state({ session: 'off' }), false)).toBe('off');
    expect(voicePhase(state({ session: 'starting' }), false)).toBe('starting');
    expect(voicePhase(state({ session: 'blocked' }), false)).toBe('blocked');
    expect(voicePhase(state(), false)).toBe('ready');
    expect(voicePhase(state({ mode: 'hands-free' }), false)).toBe('listening');
    expect(voicePhase(state({ held: true }), false)).toBe('hearing');
    expect(voicePhase(state({ mode: 'hands-free', listener: 'hearing' }), false)).toBe('hearing');
    expect(voicePhase(state({ listener: 'transcribing' }), false)).toBe('transcribing');
    expect(voicePhase(state({ sending: true }), false)).toBe('thinking');
    expect(voicePhase(state(), true)).toBe('thinking');
    expect(voicePhase(state({ speaking: { entryId: 'e1', text: 'Hi.' } }), true)).toBe('speaking');
  });

  it('puts hearing before speaking: pressing to talk cuts the reading', () => {
    expect(voicePhase(state({ held: true, speaking: { entryId: 'e1', text: 'Hi.' } }), false)).toBe('hearing');
  });

  it('has a label for every phase', () => {
    expect(Object.keys(VOICE_LABEL)).toHaveLength(10);
  });
});

describe('voice-reducer hint', () => {
  it('says why the mic can not be used, or that replies are text only', () => {
    expect(voiceHint(state({ speech: null }))).toBeNull();
    expect(voiceHint(state({ speech: { transcribe: false, speak: false, rundown: false } }))).toContain('--whisper-url');
    expect(voiceHint(state({ session: 'blocked', failure: 'Microphone blocked: allow it' }))).toBe('Microphone blocked: allow it');
    expect(voiceHint(state({ session: 'blocked' }))).toBe('The microphone is blocked.');
    expect(voiceHint(state({ speech: { transcribe: true, speak: false, rundown: false } }))).toContain('--tts-url');
    expect(voiceHint(state())).toBeNull();
    expect(canSpeak(state())).toBe(true);
    expect(canSpeak(state({ speech: { transcribe: true, speak: false, rundown: false } }))).toBe(false);
  });
});

describe('voice-reducer transitions', () => {
  it('starts, stops and keeps a block across a stop', () => {
    let s = reducer.reduce(reducer.initial('push-to-talk'), { type: 'speech', speech: FULL });
    s = reducer.reduce(s, { type: 'starting' });
    expect(s.session).toBe('starting');
    s = reducer.reduce(s, { type: 'started' });
    expect(s.session).toBe('on');
    s = reducer.reduce(s, { type: 'held', on: true });
    s = reducer.reduce(s, { type: 'stopped' });
    expect(s).toMatchObject({ session: 'off', held: false, listener: 'idle' });
    s = reducer.reduce(s, { type: 'blocked', message: 'no mic' });
    s = reducer.reduce(s, { type: 'stopped' });
    expect(s).toMatchObject({ session: 'blocked', failure: 'no mic' });
  });

  it('ignores a late start after a stop, and a mode change lets go', () => {
    const stopped = reducer.reduce(state({ session: 'off' }), { type: 'started' });
    expect(stopped.session).toBe('off');
    expect(reducer.reduce(state({ held: true }), { type: 'mode', mode: 'hands-free' })).toMatchObject({ mode: 'hands-free', held: false });
  });

  it('says why there is no microphone before anyone presses it', () => {
    expect(voiceProblem(state(), true)).toBeNull();
    expect(voiceProblem(state({ speech: null }), true)).toBeNull();
    expect(voiceProblem(state({ speech: null }), false)).toContain('https or localhost');
    expect(voiceProblem(state({ speech: { ...FULL, transcribe: false } }), true)).toContain('--whisper-url');
    expect(voiceProblem(state({ session: 'blocked', failure: 'Allow it.' }), true)).toBe('Allow it.');
    // Text-only replies don't take the microphone away.
    expect(voiceProblem(state({ speech: { ...FULL, speak: false } }), true)).toBeNull();
  });
});
