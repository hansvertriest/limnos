/** @mechanic voice-conversation */
import type { SpeechStatus } from '../../contract/ui-api-contract';
import type { Utterance } from '../voice/reply-narration';
import type { VoiceMode, VoicePhase, VoiceState } from './voice-state';

export type VoiceAction =
  | { readonly type: 'speech'; readonly speech: SpeechStatus }
  | { readonly type: 'starting' }
  | { readonly type: 'started' }
  | { readonly type: 'blocked'; readonly message: string }
  | { readonly type: 'stopped' }
  | { readonly type: 'mode'; readonly mode: VoiceMode }
  | { readonly type: 'listener'; readonly listener: VoiceState['listener'] }
  | { readonly type: 'held'; readonly on: boolean }
  | { readonly type: 'level'; readonly level: number }
  | { readonly type: 'sending'; readonly on: boolean }
  | { readonly type: 'rundown'; readonly pending: boolean }
  | { readonly type: 'speaking'; readonly utterance: Utterance | null }
  | { readonly type: 'failed'; readonly message: string }
  | { readonly type: 'dismiss' };

/** Folds the voice conversation's events into voice-state (a Reducer: state in, new state out). */
export class VoiceReducer {
  public initial(mode: VoiceMode): VoiceState {
    return { speech: null, session: 'off', mode, listener: 'idle', held: false, level: 0, sending: false, rundownPending: false, speaking: null, failure: null };
  }

  public reduce(state: VoiceState, action: VoiceAction): VoiceState {
    switch (action.type) {
      case 'speech':
        return { ...state, speech: action.speech };
      case 'starting':
        return { ...state, session: 'starting', failure: null };
      case 'started':
        return state.session === 'starting' ? { ...state, session: 'on' } : state;
      case 'blocked':
        return { ...state, session: 'blocked', held: false, failure: action.message };
      case 'stopped':
        return { ...state, session: state.session === 'blocked' ? 'blocked' : 'off', listener: 'idle', held: false, level: 0, sending: false, rundownPending: false, speaking: null };
      case 'mode':
        return { ...state, mode: action.mode, held: false };
      case 'listener':
        return { ...state, listener: action.listener };
      case 'held':
        return { ...state, held: action.on };
      case 'level':
        return { ...state, level: action.level };
      case 'sending':
        return { ...state, sending: action.on };
      case 'rundown':
        return state.rundownPending === action.pending ? state : { ...state, rundownPending: action.pending };
      case 'speaking':
        return { ...state, speaking: action.utterance };
      case 'failed':
        return { ...state, failure: action.message };
      case 'dismiss':
        return { ...state, failure: null };
    }
  }
}

/** What the voice controls show, given whether a buddy turn runs. */
export function voicePhase(state: VoiceState, buddyBusy: boolean): VoicePhase {
  if (state.speech?.transcribe !== true) {
    return 'unavailable';
  }
  if (state.session !== 'on') {
    return state.session;
  }
  if (state.held || state.listener === 'hearing') {
    return 'hearing';
  }
  if (state.listener === 'transcribing') {
    return 'transcribing';
  }
  if (state.speaking !== null) {
    return 'speaking';
  }
  if (state.sending || buddyBusy || state.rundownPending) {
    return 'thinking';
  }
  return state.mode === 'push-to-talk' ? 'ready' : 'listening';
}

/** Replies are read aloud: a TTS server answers. Without it the buddy is text only. */
export function canSpeak(state: VoiceState): boolean {
  return state.speech?.speak === true;
}

/** The hint under a mic that can't be used, or null. */
export function voiceHint(state: VoiceState): string | null {
  if (state.speech === null) {
    return null;
  }
  if (!state.speech.transcribe) {
    return 'Voice is off: start `limnos ui` with --whisper-url (or LIMNOS_WHISPER_URL) to talk to the buddy.';
  }
  if (state.session === 'blocked') {
    return state.failure ?? 'The microphone is blocked.';
  }
  if (!state.speech.speak) {
    return 'Replies are text only: no TTS server (--tts-url).';
  }
  return null;
}

/**
 * Why a microphone can't be offered, known before the first press on it: a page over plain http has
 * none (`secure` is the window's `isSecureContext`), the server has no speech to text, or the browser
 * refused it. Null when it can, or until the server has said what it offers.
 */
export function voiceProblem(state: VoiceState, secure: boolean): string | null {
  if (!secure) {
    return 'Voice needs https or localhost: over plain http the browser offers no microphone.';
  }
  return state.speech?.transcribe === false || state.session === 'blocked' ? voiceHint(state) : null;
}

/** The phase in words, for the voice bar. */
export const VOICE_LABEL: Readonly<Record<VoicePhase, string>> = {
  unavailable: 'voice off',
  off: 'voice',
  starting: 'opening the mic…',
  blocked: 'mic blocked',
  ready: 'hold to talk',
  listening: 'listening',
  hearing: 'hearing you',
  transcribing: 'transcribing…',
  thinking: 'thinking…',
  speaking: 'speaking',
};
