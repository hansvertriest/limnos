import { signal } from '@preact/signals';
import { describe, expect, it } from 'vitest';
import type { BuddyEntry, BuddyView, SpeechStatus } from '../../contract/ui-api-contract';
import type { Utterance } from '../voice/reply-narration';
import type { Capture, ListenerEvents, ListenerState } from '../voice/voice-listener';
import type { BuddyState } from './buddy-state';
import { buddyView } from './review-fixtures.test-support';
import { LOGGED, VoiceStore } from './voice-store';
import type { ConversationListener, ConversationPlayback, ConversationRundowns, ModePreference, VoiceBuddy } from './voice-store';
import type { RundownProgress } from '../voice/rundown-feed';
import type { VoiceMode } from './voice-state';

function buddyState(view: Partial<BuddyView> = {}, repo = 'backend'): BuddyState {
  return { runId: 'r', subject: repo, view: buddyView({ repo, ...view }), connected: true, open: true, tab: 'chat', compose: '', about: null, failure: null };
}

/** A step's buddy: its subject key and a step view. */
function stepState(view: Partial<BuddyView> = {}, path = 'plan'): BuddyState {
  return { ...buddyState(), subject: `~steps/${path}`, view: buddyView({ subject: { kind: 'step', path, label: path }, pr: '', repo: '', title: path, ...view }) };
}

const proposal = (state: 'pending' | 'logged'): BuddyEntry => ({
  kind: 'proposal', id: 'p1', at: '2026-12-28T10:00:00Z', state, draft: { problem: 'Rounds twice', fix: 'Round once', priority: 'must' },
});

class FakeBuddy implements VoiceBuddy {
  public readonly state = signal<BuddyState | null>(buddyState());
  public readonly sent: { text: string; voice: boolean }[] = [];
  public readonly decided: { proposal: string; decision: 'log' | 'decline' }[] = [];

  public send(text: string, options: { readonly voice: true }): Promise<boolean> {
    this.sent.push({ text, voice: options.voice });
    return Promise.resolve(true);
  }

  public decide(proposalId: string, decision: 'log' | 'decline'): Promise<void> {
    this.decided.push({ proposal: proposalId, decision });
    const current = this.state.value;
    if (current?.view !== null && current !== null) {
      const entries = current.view.entries.map(e => (e.kind === 'proposal' && e.id === proposalId ? { ...e, state: decision === 'log' ? 'logged' as const : 'declined' as const } : e));
      this.state.value = { ...current, view: { ...current.view, entries } };
    }
    return Promise.resolve();
  }
}

class FakeListener implements ConversationListener {
  public readonly state = signal<ListenerState>('off');
  public readonly level = signal(0);
  public readonly calls: string[] = [];
  public capture: Capture | undefined;

  constructor(public readonly events: ListenerEvents) {}

  public start(capture: Capture): Promise<void> {
    this.calls.push(`start:${capture}`);
    this.capture = capture;
    this.state.value = 'idle';
    return Promise.resolve();
  }

  public stop(): void {
    this.calls.push('stop');
    this.state.value = 'off';
  }

  public setCapture(capture: Capture): void {
    this.capture = capture;
  }

  public pause(): void {
    this.calls.push('pause');
  }

  public resume(): void {
    this.calls.push('resume');
  }

  public begin(): void {
    this.calls.push('begin');
    this.state.value = 'hearing';
  }

  public end(cancel = false): void {
    this.calls.push(cancel ? 'cancel' : 'end');
    this.state.value = 'idle';
  }
}

class FakePlayback implements ConversationPlayback {
  public readonly current = signal<Utterance | null>(null);
  public readonly playing = signal(false);
  public readonly said: Utterance[] = [];
  public stops = 0;

  public enqueue(utterances: readonly Utterance[]): void {
    this.said.push(...utterances);
  }

  public stop(): void {
    this.stops += 1;
  }

  public unlock(): void {
    // Nothing to unlock in a test.
  }
}

class FakeRundowns implements ConversationRundowns {
  public readonly version = signal(0);
  public readonly requests: string[] = [];
  public clears = 0;
  private readonly rundowns = new Map<string, RundownProgress>();

  public request(entryId: string): void {
    this.requests.push(entryId);
    this.rundowns.set(entryId, { text: '', state: 'coming' });
  }

  public progress(entryId: string): RundownProgress | undefined {
    return this.rundowns.get(entryId);
  }

  public clear(): void {
    this.clears += 1;
    this.rundowns.clear();
    // Like RundownFeed: clearing is a change its followers see.
    this.version.value += 1;
  }

  public set(entryId: string, text: string, state: RundownProgress['state']): void {
    this.rundowns.set(entryId, { text, state });
    this.version.value += 1;
  }
}

function setup(speech: SpeechStatus = { transcribe: true, speak: true, rundown: false }, mode: VoiceMode = 'push-to-talk') {
  const buddy = new FakeBuddy();
  const rundowns = new FakeRundowns();
  const playback = new FakePlayback();
  let listener: FakeListener | undefined;
  const preference: ModePreference = { read: () => mode, write: () => undefined };
  const voice = new VoiceStore({
    buddy,
    api: { speechStatus: () => Promise.resolve(speech) },
    listener: events => {
      listener = new FakeListener(events);
      return listener;
    },
    playback,
    preference,
    rundowns,
  });
  if (listener === undefined) {
    throw new Error('no listener');
  }
  return { voice, buddy, playback, listener, rundowns };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

async function on(world: ReturnType<typeof setup>): Promise<void> {
  await world.voice.check();
  await world.voice.start();
  expect(world.voice.state.value.session).toBe('on');
}

describe('voice-store push to talk', () => {
  it('a hold before the session is on opens the mic, records, and the release sends the words via buddy.send', async () => {
    const world = setup();
    await world.voice.check();
    world.voice.press();
    await flush();
    expect(world.voice.state.value.session).toBe('on');
    expect(world.listener.calls).toEqual(['start:held', 'begin']);
    expect(world.voice.phase.value).toBe('hearing');
    world.voice.release();
    expect(world.listener.calls.at(-1)).toBe('end');
    world.listener.events.utterance('Is this safe?');
    await flush();
    expect(world.buddy.sent).toEqual([{ text: 'Is this safe?', voice: true }]);
  });

  it('does nothing without speech to text', async () => {
    const world = setup({ transcribe: false, speak: false, rundown: false });
    await world.voice.check();
    world.voice.press();
    await flush();
    expect(world.listener.calls).toEqual([]);
    expect(world.voice.phase.value).toBe('unavailable');
  });

  it('holds back the sentences that arrive while held, and reads them on release', async () => {
    const world = setup();
    await on(world);
    world.voice.press();
    world.buddy.state.value = buddyState({ entries: [{ kind: 'buddy', id: 'e1', at: 'x', text: 'First point. Second point.' }] });
    expect(world.playback.said).toEqual([]);
    world.voice.release();
    expect(world.playback.said.map(u => u.text)).toEqual(['First point.', 'Second point.']);
  });

  it('a press stops the reading', async () => {
    const world = setup();
    await on(world);
    const before = world.playback.stops;
    world.voice.press();
    expect(world.playback.stops).toBe(before + 1);
  });
});

describe('voice-store fix cards', () => {
  it('"log it" answers the pending card with decide, and says Logged', async () => {
    const world = setup();
    world.buddy.state.value = buddyState({ entries: [proposal('pending')] });
    await on(world);
    world.listener.events.utterance('Yes, log it.');
    await flush();
    expect(world.buddy.decided).toEqual([{ proposal: 'p1', decision: 'log' }]);
    expect(world.buddy.sent).toEqual([]);
    expect(world.playback.said).toEqual([{ entryId: 'p1', text: LOGGED }]);
  });

  it('"no change" declines it, silently; words without a card go to the buddy', async () => {
    const world = setup();
    world.buddy.state.value = buddyState({ entries: [proposal('pending')] });
    await on(world);
    world.listener.events.utterance('no change');
    await flush();
    expect(world.buddy.decided).toEqual([{ proposal: 'p1', decision: 'decline' }]);
    expect(world.playback.said).toEqual([]);
    world.listener.events.utterance('log it');
    await flush();
    expect(world.buddy.sent).toEqual([{ text: 'log it', voice: true }]);
  });

  it('does not say Logged when replies are text only', async () => {
    const world = setup({ transcribe: true, speak: false, rundown: false });
    world.buddy.state.value = buddyState({ entries: [proposal('pending')] });
    await on(world);
    world.listener.events.utterance('log it');
    await flush();
    expect(world.buddy.decided).toHaveLength(1);
    expect(world.playback.said).toEqual([]);
  });
});

describe('voice-store on a step', () => {
  it('sends what is said to the step\'s buddy and answers its fix card', async () => {
    const world = setup();
    world.buddy.state.value = stepState({ entries: [proposal('pending')] });
    await on(world);
    world.listener.events.utterance('log it');
    await flush();
    expect(world.buddy.decided).toEqual([{ proposal: 'p1', decision: 'log' }]);
    expect(world.playback.said).toEqual([{ entryId: 'p1', text: LOGGED }]);
    world.listener.events.utterance('Is the scope too wide?');
    await flush();
    expect(world.buddy.sent).toEqual([{ text: 'Is the scope too wide?', voice: true }]);
    expect(world.voice.state.value.session).toBe('on');
  });

  it('a change from a PR to a step, or to another step, stops the session', async () => {
    const world = setup();
    await on(world);
    world.buddy.state.value = stepState();
    expect(world.voice.state.value.session).toBe('off');
    world.buddy.state.value = stepState({}, 'plan');
    await world.voice.start();
    expect(world.voice.state.value.session).toBe('on');
    world.buddy.state.value = stepState({}, 'build/01-a/implement');
    expect(world.voice.state.value.session).toBe('off');
  });
});

describe('voice-store session', () => {
  it('a PR change stops the session', async () => {
    const world = setup();
    await on(world);
    world.buddy.state.value = buddyState({}, 'frontend');
    expect(world.voice.state.value.session).toBe('off');
    expect(world.listener.calls.at(-1)).toBe('stop');
  });

  it('closing the review (no buddy) stops it too', async () => {
    const world = setup();
    await on(world);
    world.buddy.state.value = null;
    expect(world.voice.state.value.session).toBe('off');
  });

  it('a refused mic blocks the session and silences the reading', async () => {
    const world = setup();
    await on(world);
    world.listener.events.blocked('Microphone blocked');
    expect(world.voice.state.value.session).toBe('blocked');
    expect(world.voice.phase.value).toBe('blocked');
  });

  it('hands-free does not listen while a reply is read', async () => {
    const world = setup({ transcribe: true, speak: true, rundown: false }, 'hands-free');
    await on(world);
    expect(world.listener.calls[0]).toBe('start:voice');
    world.playback.playing.value = true;
    world.playback.playing.value = false;
    expect(world.listener.calls.slice(-2)).toEqual(['pause', 'resume']);
  });
});

describe('voice-store rundowns', () => {
  const RUNDOWN: SpeechStatus = { transcribe: true, speak: true, rundown: true };
  const long = (id = 'e1'): BuddyEntry => ({ kind: 'buddy', id, at: 'x', text: '## Findings\n- one\n- two\n\nWhich first?' });

  it('says a long reply as its rundown, thinking until it comes', async () => {
    const world = setup(RUNDOWN);
    await on(world);
    world.buddy.state.value = buddyState({ entries: [long()], status: 'idle' });
    expect(world.rundowns.requests).toEqual(['e1']);
    expect(world.playback.said).toEqual([]);
    expect(world.voice.state.value.rundownPending).toBe(true);
    expect(world.voice.phase.value).toBe('thinking');
    world.rundowns.set('e1', 'Two findings. Which first?', 'done');
    expect(world.playback.said.map(u => u.text)).toEqual(['Two findings.', 'Which first?']);
    expect(world.voice.state.value.rundownPending).toBe(false);
  });

  it('falls back to the literal reply when the rundown fails', async () => {
    const world = setup(RUNDOWN);
    await on(world);
    world.buddy.state.value = buddyState({ entries: [long()], status: 'idle' });
    world.rundowns.set('e1', '', 'failed');
    expect(world.playback.said.map(u => u.text)).toEqual(['Findings', 'one', 'two', 'Which first?']);
  });

  it('never asks a rundown without one on offer, or when replies are text only', async () => {
    const plain = setup({ transcribe: true, speak: true, rundown: false });
    await on(plain);
    plain.buddy.state.value = buddyState({ entries: [long()], status: 'idle' });
    expect(plain.rundowns.requests).toEqual([]);
    expect(plain.playback.said.map(u => u.text)).toContain('Which first?');

    const textOnly = setup({ transcribe: true, speak: false, rundown: true });
    await on(textOnly);
    textOnly.buddy.state.value = buddyState({ entries: [long()], status: 'idle' });
    expect(textOnly.rundowns.requests).toEqual([]);
    expect(textOnly.playback.said).toEqual([]);
  });

  it('Stop and press to talk cancel the rundowns on their way, and what they would have said', async () => {
    const world = setup(RUNDOWN);
    await on(world);
    world.buddy.state.value = buddyState({ entries: [long()], status: 'idle' });
    const clears = world.rundowns.clears;
    world.voice.stopTalking();
    expect(world.rundowns.clears).toBe(clears + 1);
    expect(world.voice.state.value.rundownPending).toBe(false);
    world.rundowns.set('e1', 'Too late.', 'done');
    expect(world.playback.said).toEqual([]);

    world.buddy.state.value = buddyState({ entries: [long(), long('e2')], status: 'idle' });
    expect(world.rundowns.requests).toEqual(['e1', 'e2']);
    world.voice.press();
    expect(world.rundowns.clears).toBe(clears + 2);
    world.voice.release();
    world.rundowns.set('e2', 'Too late.', 'done');
    expect(world.playback.said).toEqual([]);
  });

  it('ending the session drops the rundowns on their way without asking them again', async () => {
    const world = setup(RUNDOWN);
    await on(world);
    world.buddy.state.value = buddyState({ entries: [long()], status: 'idle' });
    expect(world.rundowns.requests).toEqual(['e1']);
    world.voice.stop();
    expect(world.voice.state.value.session).toBe('off');
    expect(world.rundowns.requests).toEqual(['e1']);
    world.rundowns.set('e1', 'Too late.', 'done');
    expect(world.playback.said).toEqual([]);
  });

  it('a subject change cancels them', async () => {
    const world = setup(RUNDOWN);
    await on(world);
    world.buddy.state.value = buddyState({ entries: [long()], status: 'idle' });
    const clears = world.rundowns.clears;
    world.buddy.state.value = stepState();
    expect(world.voice.state.value.session).toBe('off');
    expect(world.rundowns.clears).toBe(clears + 1);
  });

  it('says Logged only after the reply before it was said', async () => {
    const world = setup(RUNDOWN);
    world.buddy.state.value = buddyState({ entries: [proposal('pending')] });
    await on(world);
    world.buddy.state.value = buddyState({ entries: [proposal('pending'), long()], status: 'idle' });
    world.listener.events.utterance('log it');
    await flush();
    expect(world.buddy.decided).toHaveLength(1);
    expect(world.playback.said).toEqual([]);
    world.rundowns.set('e1', 'Two findings.', 'done');
    expect(world.playback.said.map(u => u.text)).toEqual(['Two findings.', LOGGED]);
  });
});
