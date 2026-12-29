/**
 * @entity voice-state
 * @holds The browser's state of the Review Buddy's voice: what speech the server offers (null until asked; also whether a rundown is offered), the session (off, starting, on, or blocked when the mic was refused), the mode (push to talk or hands-free), what the listener is doing (idle, hearing, transcribing), whether the talk control is held, the mic level, whether a heard message is on its way, whether a reply's rundown is on its way, the utterance being spoken, and the last failure.
 * @invariant Changed only by voice-conversation's reducer.
 * @invariant In push to talk the microphone records only while held.
 * @dependsOn ui-api-contract, reply-narration
 */
import type { SpeechStatus } from '../../contract/ui-api-contract';
import type { Utterance } from '../voice/reply-narration';

export type VoiceMode = 'push-to-talk' | 'hands-free';

/**
 * What the voice controls show. `unavailable`: no speech to text, so no mic; `blocked`: the mic was
 * refused; `ready` (push to talk) and `listening` (hands-free) wait for the user; `hearing` records;
 * `transcribing` waits on speech to text; `thinking` waits on the buddy (or a reply's rundown); `speaking` reads its reply.
 */
export type VoicePhase = 'unavailable' | 'off' | 'starting' | 'blocked' | 'ready' | 'listening' | 'hearing' | 'transcribing' | 'thinking' | 'speaking';

export interface VoiceState {
  readonly speech: SpeechStatus | null;
  readonly session: 'off' | 'starting' | 'on' | 'blocked';
  readonly mode: VoiceMode;
  readonly listener: 'idle' | 'hearing' | 'transcribing';
  readonly held: boolean;
  /** The mic's loudness, 0…1. */
  readonly level: number;
  /** A heard message was sent and the buddy hasn't started on it yet. */
  readonly sending: boolean;
  /** A reply's spoken rundown is on its way: the voice still thinks. */
  readonly rundownPending: boolean;
  readonly speaking: Utterance | null;
  readonly failure: string | null;
}
