/**
 * @mechanic voice-conversation
 * @responsibility Run the Review Buddy's voice conversation for the open review subject (a PR or a step) in either mode, push to talk (the default) or hands-free: send what the user says as a message to that subject's buddy, answer a fix card when the user says "log it" or "no change" (and say "Logged" back), say the buddy's replies as spoken rundowns and its fix cards aloud, and let the user stop the reading.
 * @hides The voice session's state machine (push to talk: ready → hearing while held → transcribing → thinking → speaking → ready; hands-free: listening ⇄ hearing → transcribing → thinking → speaking → listening), staying in thinking while a reply's rundown is on its way, asking for rundowns only while the session speaks (TTS and rundown offered, r15), opening the mic and unlocking audio within the user's tap, a hold that starts the session, pressing to talk stopping the reading, holding back new reading while held, not listening hands-free while a reply is read, asking the server what speech it offers, ending the session when the subject changes (by its subject key), what Stop drops (what is queued, the rundowns on their way, and the rest of what is on screen, never the buddy's turn), "Logged" waiting behind a reply whose rundown is on its way, and the mode preference in localStorage.
 * @interface `check()`, `start()`, `stop()`, `press()`, `release()`, `stopTalking()`, `setMode(mode)`, `dismissFailure()`, `dispose()`; the `state` (voice-state) and `phase` signals.
 * @dependsOn voice-state, voice-listener, speech-playback, reply-narration, rundown-feed, buddy-view-store, ui-api-client, ui-api-contract, buddy-view-state, review-subject
 * @rejected Voice logic in the overlay component: the turn state would be spread over the mic button, the composer and the chat.
 * @rejected Cutting in by voice while a reply plays (hands-free): the mic hears the reply; the user presses to talk or Stop instead.
 */
import { computed, effect, signal } from '@preact/signals';
import type { ReadonlySignal, Signal } from '@preact/signals';
import type { SpeechStatus } from '../../contract/ui-api-contract';
import { pendingProposal, ReplyNarration, voiceDecision } from '../voice/reply-narration';
import type { Utterance } from '../voice/reply-narration';
import type { RundownSource } from '../voice/rundown-feed';
import type { Capture, ListenerEvents, ListenerState } from '../voice/voice-listener';
import { isBusy } from './buddy-reducer';
import type { BuddyState } from './buddy-state';
import { VoiceReducer, voicePhase } from './voice-reducer';
import type { VoiceAction } from './voice-reducer';
import type { VoiceMode, VoicePhase, VoiceState } from './voice-state';

/** The part of the buddy store voice uses. */
export interface VoiceBuddy {
  readonly state: ReadonlySignal<BuddyState | null>;
  send(text: string, options: { readonly voice: true }): Promise<boolean>;
  decide(proposal: string, decision: 'log' | 'decline'): Promise<void>;
}

export interface SpeechApi {
  speechStatus(): Promise<SpeechStatus>;
}

/** The part of a voice listener the conversation drives. */
export interface ConversationListener {
  readonly state: ReadonlySignal<ListenerState>;
  readonly level: ReadonlySignal<number>;
  start(capture: Capture): Promise<void>;
  stop(): void;
  setCapture(capture: Capture): void;
  pause(): void;
  resume(): void;
  begin(): void;
  end(cancel?: boolean): void;
}

export interface ConversationPlayback {
  readonly current: ReadonlySignal<Utterance | null>;
  readonly playing: ReadonlySignal<boolean>;
  enqueue(utterances: readonly Utterance[]): void;
  stop(): void;
  unlock(): void;
}

/** The rundowns the conversation asks for: what narration needs, a tick when one changes, and dropping them all. */
export interface ConversationRundowns extends RundownSource {
  readonly version: ReadonlySignal<number>;
  clear(): void;
}

/** The mode the user last chose; push to talk until they choose. */
export interface ModePreference {
  read(): VoiceMode;
  write(mode: VoiceMode): void;
}

export interface VoiceDeps {
  readonly buddy: VoiceBuddy;
  readonly api: SpeechApi;
  readonly listener: (events: ListenerEvents) => ConversationListener;
  readonly playback: ConversationPlayback;
  readonly preference: ModePreference;
  /** Without it replies are read literally. */
  readonly rundowns?: ConversationRundowns;
}

const CAPTURE: Readonly<Record<VoiceMode, Capture>> = { 'push-to-talk': 'held', 'hands-free': 'voice' };

/** The Review Buddy's voice, folded by {@link VoiceReducer}. */
export class VoiceStore {
  private readonly reducer = new VoiceReducer();
  private readonly current: Signal<VoiceState>;
  private readonly phaseState: ReadonlySignal<VoicePhase>;
  private readonly listener: ConversationListener;
  private narration = new ReplyNarration();
  /** Sentences that came while held: read on release. */
  private heldBack: Utterance[] = [];
  /** Said by the conversation itself ("Logged."), waiting behind a reply whose rundown is on its way. */
  private afterRundown: Utterance[] = [];
  /** The review subject the session talks about: run and subject key. */
  private subject: string | undefined;
  private readonly disposers: (() => void)[] = [];

  constructor(private readonly deps: VoiceDeps) {
    this.current = signal<VoiceState>(this.reducer.initial(deps.preference.read()));
    this.listener = deps.listener({
      utterance: text => void this.heard(text),
      blocked: message => this.blocked(message),
      error: message => this.dispatch({ type: 'failed', message }),
    });
    this.phaseState = computed(() => {
      const buddy = deps.buddy.state.value;
      return voicePhase(this.current.value, buddy !== null && isBusy(buddy));
    });
    this.disposers.push(
      effect(() => {
        const heard = this.listener.state.value;
        this.dispatch({ type: 'listener', listener: heard === 'hearing' || heard === 'transcribing' ? heard : 'idle' });
      }),
      effect(() => this.dispatch({ type: 'level', level: this.listener.level.value })),
      effect(() => this.dispatch({ type: 'speaking', utterance: deps.playback.current.value })),
      effect(() => {
        const playing = deps.playback.playing.value;
        if (this.current.peek().session === 'on' && this.current.peek().mode === 'hands-free') {
          if (playing) {
            this.listener.pause();
          } else {
            this.listener.resume();
          }
        }
      }),
      effect(() => {
        // A rundown that grows or ends is new to say, as a buddy change is.
        void deps.rundowns?.version.value;
        this.follow(deps.buddy.state.value);
      }),
    );
  }

  public get state(): ReadonlySignal<VoiceState> {
    return this.current;
  }

  public get phase(): ReadonlySignal<VoicePhase> {
    return this.phaseState;
  }

  /** Asks the server what speech it offers; on load and when the window comes back. */
  public async check(): Promise<void> {
    let speech: SpeechStatus;
    try {
      speech = await this.deps.api.speechStatus();
    } catch {
      speech = { transcribe: false, speak: false, rundown: false };
    }
    this.dispatch({ type: 'speech', speech });
    if (!speech.transcribe && this.current.value.session !== 'off') {
      this.stop();
    }
  }

  /** Starts talking to the open subject's buddy (a PR's or a step's). Call within the user's tap: it opens the mic and unlocks audio. */
  public async start(): Promise<void> {
    const state = this.current.value;
    const buddy = this.deps.buddy.state.value;
    if (state.speech?.transcribe !== true || buddy === null || state.session === 'on' || state.session === 'starting') {
      return;
    }
    this.subject = sessionKey(buddy);
    this.narration = new ReplyNarration();
    this.narration.skip(buddy.view?.entries ?? []);
    this.deps.rundowns?.clear();
    this.dispatch({ type: 'starting' });
    this.deps.playback.unlock();
    await this.listener.start(CAPTURE[state.mode]);
    if (this.current.value.session !== 'starting' || this.listener.state.value === 'off') {
      return;
    }
    this.dispatch({ type: 'started' });
    // A hold that started the session records from now.
    if (this.current.value.held && this.current.value.mode === 'push-to-talk') {
      this.listener.begin();
    }
  }

  public stop(): void {
    this.listener.stop();
    this.deps.playback.stop();
    this.heldBack = [];
    this.afterRundown = [];
    this.narration.hush(this.deps.buddy.state.peek()?.view?.entries ?? []);
    this.subject = undefined;
    this.dispatch({ type: 'stopped' });
    // Last: clearing ticks the feed, and a session still on would ask the dropped rundowns again.
    this.deps.rundowns?.clear();
  }

  /** Push to talk: the talk control went down. Stops the reading, starts the session if needed, records. */
  public press(): void {
    const state = this.current.value;
    if (state.speech?.transcribe !== true || state.mode !== 'push-to-talk' || state.held || this.deps.buddy.state.value === null) {
      return;
    }
    this.stopTalking();
    this.dispatch({ type: 'held', on: true });
    if (state.session === 'on') {
      this.listener.begin();
    } else if (state.session !== 'starting') {
      void this.start();
    }
  }

  /** Push to talk: let go. What was said is sent once its tail is recorded; what came meanwhile is read. */
  public release(): void {
    if (!this.current.value.held) {
      return;
    }
    this.dispatch({ type: 'held', on: false });
    this.listener.end();
    const waiting = this.heldBack;
    this.heldBack = [];
    this.say(waiting);
  }

  /** Stop: the reading goes silent, and what is on screen now won't be read. The buddy's turn goes on. */
  public stopTalking(): void {
    this.heldBack = [];
    this.afterRundown = [];
    this.deps.playback.stop();
    this.narration.hush(this.deps.buddy.state.value?.view?.entries ?? []);
    this.deps.rundowns?.clear();
    this.dispatch({ type: 'rundown', pending: false });
  }

  public setMode(mode: VoiceMode): void {
    const state = this.current.value;
    if (mode === state.mode) {
      return;
    }
    if (state.held) {
      this.listener.end(true);
    }
    this.dispatch({ type: 'mode', mode });
    this.deps.preference.write(mode);
    if (state.session === 'on') {
      this.listener.setCapture(CAPTURE[mode]);
      if (mode === 'hands-free' && this.deps.playback.playing.value) {
        this.listener.pause();
      }
    }
  }

  public dismissFailure(): void {
    this.dispatch({ type: 'dismiss' });
  }

  public dispose(): void {
    this.stop();
    for (const dispose of this.disposers) {
      dispose();
    }
  }

  /** Follows the buddy: a new subject (another PR or step) ends the session; new reply sentences and cards are read. */
  private follow(buddy: BuddyState | null): void {
    const state = this.current.peek();
    if (state.session === 'off' || state.session === 'blocked') {
      return;
    }
    if (buddy === null || sessionKey(buddy) !== this.subject) {
      this.stop();
      return;
    }
    if (buddy.view === null || state.session !== 'on') {
      return;
    }
    const speaks = state.speech?.speak === true;
    // r15: a rundown is asked only while this session speaks; else replies are read (or skipped) literally.
    const feed = speaks && state.speech?.rundown === true ? this.deps.rundowns : undefined;
    const utterances = this.narration.next(buddy.view.entries, buddy.view.status, feed);
    const waiting = this.narration.waiting(buddy.view.entries);
    this.dispatch({ type: 'rundown', pending: waiting });
    if (speaks) {
      this.say(utterances);
      if (!waiting && this.afterRundown.length > 0) {
        const after = this.afterRundown;
        this.afterRundown = [];
        this.say(after);
      }
    }
  }

  private say(utterances: readonly Utterance[]): void {
    if (utterances.length === 0) {
      return;
    }
    if (this.current.peek().held) {
      this.heldBack.push(...utterances);
    } else {
      this.deps.playback.enqueue(utterances);
    }
  }

  /** What the user said: an answer to the pending fix card, or a message to the buddy. */
  private async heard(text: string): Promise<void> {
    const buddy = this.deps.buddy.state.peek();
    if (buddy === null || this.current.peek().session !== 'on') {
      return;
    }
    const proposal = pendingProposal(buddy.view?.entries ?? []);
    const decision = proposal !== undefined ? voiceDecision(text) : null;
    if (proposal !== undefined && decision !== null) {
      await this.deps.buddy.decide(proposal.id, decision);
      if (decision === 'log' && this.current.peek().speech?.speak === true && wasLogged(this.deps.buddy.state.peek(), proposal.id)) {
        const logged = { entryId: proposal.id, text: LOGGED };
        if (this.narration.waiting(this.deps.buddy.state.peek()?.view?.entries ?? [])) {
          this.afterRundown.push(logged);
        } else {
          this.say([logged]);
        }
      }
      return;
    }
    this.dispatch({ type: 'sending', on: true });
    try {
      await this.deps.buddy.send(text, { voice: true });
    } finally {
      this.dispatch({ type: 'sending', on: false });
    }
  }

  private blocked(message: string): void {
    this.deps.playback.stop();
    this.dispatch({ type: 'blocked', message });
  }

  private dispatch(action: VoiceAction): void {
    const next = this.reducer.reduce(this.current.peek(), action);
    if (next !== this.current.peek()) {
      this.current.value = next;
    }
  }
}

/** What is said when a fix card was logged by voice. */
export const LOGGED = 'Logged.';

function wasLogged(buddy: BuddyState | null, proposal: string): boolean {
  return buddy?.view?.entries.some(entry => entry.kind === 'proposal' && entry.id === proposal && entry.state === 'logged') === true;
}

/** Which subject a session is about: the run and the buddy's subject key. */
function sessionKey(buddy: BuddyState): string {
  return `${buddy.runId}\u0000${buddy.subject}`;
}

const MODE_KEY = 'limnos.voice.mode';

/** The mode in localStorage; a storage that throws reads as push to talk and forgets. */
export function storedModePreference(storage: () => Pick<Storage, 'getItem' | 'setItem'> = () => localStorage): ModePreference {
  return {
    read: () => {
      try {
        return storage().getItem(MODE_KEY) === 'hands-free' ? 'hands-free' : 'push-to-talk';
      } catch {
        return 'push-to-talk';
      }
    },
    write: mode => {
      try {
        storage().setItem(MODE_KEY, mode);
      } catch {
        // Only the next session's starting mode is at stake.
      }
    },
  };
}
