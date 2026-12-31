/**
 * @mechanic buddy-view-store
 * @responsibility Hold one review subject's Review Buddy in the browser (a PR's or a step's): follow its stream, start it when the subject opens or, on a phone, only when the user opens its sheet, send messages (the subject is the context), answer fix cards, edit and remove fixes, and expose whether the review is done.
 * @hides A reducer behind a small reactive store (Preact signals). Hides the buddy stream by subject key (snapshot, entries, reply deltas, status, fixes), asking the server to greet once per subject and never for a subject that is only followed (following costs no agent turn; a switch of base then waits for the first start or message), building the context of a message (the finding asked about for a PR; the output, line or output comment asked about for a step), the overlay's open/collapsed state (open by default only on a screen of at least 1280 px, then as the user left it) and tab, keeping an unsent message (and what it asks about) per run and subject, so it is there again when the subject is, and turning failed calls into one message the overlay shows.
 * @interface open(runId, subject key, base?) follows the subject and starts its buddy (also one only followed so far); follow(runId, subject key, base?) the same without the start: fixes, done, the step's `comments` frames, finish() and send() all work, and a message sent first takes the greeting's place; close(); setBase(base) (the review base shown, sent with every start and message of a PR subject, and on a switch at once as a start when the conversation has started; the stream and the conversation stay); send(), stop(), finish(), decide(proposal, decision), updateFix(id, patch), removeFix(id), saveFixToProject(id) → the project file written; setOpen, setTab, compose(text), ask(finding or output context?); onStepReview(listener) hears a step's output review from its stream's `comments` frames; the `state`, `done` and `fixes` signals.
 * @dependsOn ui-api-client, ui-api-contract, buddy-view-state, review-subject, review-base
 * @rejected Reply text in component state: the review head (fix count, done) and the voice conversation read the same conversation.
 */
import { computed, signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { parseSubjectKey } from '../../contract/ui-api-contract';
import type { BuddyContext, BuddyFrame, BuddyView, FixPatch, OutputReview, ReviewBase, ReviewFix } from '../../contract/ui-api-contract';
import type { UiApiClient } from '../api/ui-api-client';
import { BuddyReducer, buddyContext, fixesOf, reviewDone } from './buddy-reducer';
import type { BuddyAction } from './buddy-reducer';
import type { BuddyState } from './buddy-state';

export type BuddyApi = Pick<UiApiClient, 'startBuddy' | 'sendBuddy' | 'stopBuddy' | 'finishBuddy' | 'decideProposal' | 'updateFix' | 'removeFix' | 'saveFixToProject' | 'streamBuddy'>;

/** From this width the overlay opens with the review, floating over it; below it, it starts as the pill. */
export const WIDE_PX = 1280;

function wideScreen(): boolean {
  return globalThis.matchMedia?.(`(min-width: ${WIDE_PX}px)`).matches ?? true;
}

function draftKey(runId: string, subject: string): string {
  return `${runId}\0${subject}`;
}

/** Hears a step's output review as the step buddy's stream brings it (another tab or device saved comments). */
export type StepReviewFrameListener = (runId: string, review: OutputReview) => void;

/** The Review Buddy of the review subject shown (a PR or a step), folded by {@link BuddyReducer}. */
export class BuddyStore {
  private readonly current = signal<BuddyState | null>(null);
  private readonly reducer = new BuddyReducer();
  private readonly doneState = computed(() => reviewDone(this.current.value));
  private readonly fixesState = computed(() => fixesOf(this.current.value));
  private unsubscribe: (() => void) | undefined;
  private readonly reviewListeners = new Set<StepReviewFrameListener>();
  /**
   * Whether the user collapsed (true) or opened (false) the overlay; kept across subjects, so switching PRs or steps
   * doesn't pop it open again. Until they choose, it opens only on a wide screen.
   */
  private collapsed: boolean | undefined;
  /**
   * Whether the subject's conversation was started from here (a start or a message), not only followed: starting costs an
   * agent turn, so nothing but `open` and `send` may be the first to do it.
   */
  private started = false;
  /** The messages typed but not sent of the subjects left, by {@link draftKey}, until the page closes. */
  private readonly drafts = new Map<string, Pick<BuddyState, 'compose' | 'about'>>();
  /** The review base the PR is shown against; undefined until the review knows it. */
  private base: ReviewBase | undefined;

  constructor(
    private readonly api: BuddyApi,
    /** Whether the screen has room for the overlay next to the review (≥ {@link WIDE_PX}); true without a window. */
    private readonly wide: () => boolean = wideScreen,
  ) {}

  public get state(): ReadonlySignal<BuddyState | null> {
    return this.current;
  }

  /** The review is done (the buddy finished and showed the fix list): step 5 offers Reforge or Patch from here. */
  public get done(): ReadonlySignal<boolean> {
    return this.doneState;
  }

  public get fixes(): ReadonlySignal<readonly ReviewFix[]> {
    return this.fixesState;
  }

  /**
   * Follows a subject's buddy by its key and asks it to greet (once per subject, the server decides);
   * a no-op when it is already open, but for a new `base` (the review base the PR is shown against).
   * A subject that was only followed so far starts now.
   */
  public open(runId: string, subject: string, base?: ReviewBase): void {
    this.follow(runId, subject, base);
    if (!this.started) {
      this.started = true;
      void this.call(runId, subject, () => this.api.startBuddy(runId, subject, this.baseOf(subject)));
    }
  }

  /**
   * The same without the start, so it costs no agent turn (a phone's screens, r46): the fixes, `done`
   * and a step's comments come in, `finish` works, and a message sent first takes the greeting's place.
   */
  public follow(runId: string, subject: string, base?: ReviewBase): void {
    const state = this.current.value;
    if (state?.runId === runId && state.subject === subject) {
      if (base !== undefined) {
        this.setBase(base);
      }
      return;
    }
    this.close();
    this.base = base ?? this.base;
    this.current.value = { ...this.reducer.initial(runId, subject, this.collapsed === undefined ? this.wide() : !this.collapsed), ...this.drafts.get(draftKey(runId, subject)) };
    this.unsubscribe = this.api.streamBuddy(runId, subject, frame => this.onFrame(runId, subject, frame));
  }

  /**
   * The review base the PR is shown against: sent with its every start and message; the stream and
   * the conversation stay. A switch also tells the server at once (a start, which greets no one
   * twice), so a fix card answered or a fix edited before the next message reads the PR as shown. For
   * a subject that is only followed that start would be the first, so it waits for one.
   */
  public setBase(base: ReviewBase): void {
    if (this.base === base) {
      return;
    }
    this.base = base;
    const state = this.current.value;
    if (state !== null && this.started && this.baseOf(state.subject) !== undefined) {
      const { runId, subject } = state;
      void this.call(runId, subject, () => this.api.startBuddy(runId, subject, base));
    }
  }

  /** The base to send for a subject: a PR's, none for a step (it has no base). */
  private baseOf(subject: string): ReviewBase | undefined {
    return parseSubjectKey(subject)?.kind === 'pr' ? this.base : undefined;
  }

  /** Hears every step output review a `comments` frame of the open step buddy carries; returns the unsubscribe. */
  public onStepReview(listener: StepReviewFrameListener): () => void {
    this.reviewListeners.add(listener);
    return () => this.reviewListeners.delete(listener);
  }

  public close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.started = false;
    this.keepDraft();
    this.current.value = null;
  }

  private keepDraft(): void {
    const state = this.current.value;
    if (state === null) {
      return;
    }
    const { compose, about } = state;
    if (compose.trim() === '') {
      this.drafts.delete(draftKey(state.runId, state.subject));
    } else {
      this.drafts.set(draftKey(state.runId, state.subject), { compose, about });
    }
  }

  public setOpen(on: boolean): void {
    this.collapsed = !on;
    this.dispatch({ type: 'open', on });
  }

  public setTab(tab: BuddyState['tab']): void {
    this.collapsed = false;
    this.dispatch({ type: 'tab', tab });
  }

  public compose(text: string): void {
    this.dispatch({ type: 'compose', text });
  }

  /**
   * Opens the chat about the subject, and about what is given (the "ask buddy" buttons): a PR's
   * finding in words, or a step's output, line or output comment.
   */
  public ask(about: BuddyContext | string | null = null): void {
    this.collapsed = false;
    this.dispatch({ type: 'ask', about: typeof about === 'string' ? { finding: about } : about });
  }

  /** Sends what was typed (or `text`). The voice conversation sends its transcript here, with `voice`. */
  public async send(text?: string, options: { readonly voice?: boolean } = {}): Promise<boolean> {
    const state = this.current.value;
    const message = (text ?? state?.compose ?? '').trim();
    if (state === null || message === '') {
      return false;
    }
    const context = buddyContext(state);
    // From here on a start would come second, and make the buddy greet over the message.
    const first = !this.started;
    this.started = true;
    const sent = await this.call(state.runId, state.subject, () => this.api.sendBuddy(state.runId, state.subject, message, context, options.voice === true, this.baseOf(state.subject)));
    if (sent) {
      this.dispatchFor(state.runId, state.subject, { type: 'sent' });
      // Sent after its subject was left: then it is no draft any more.
      const key = draftKey(state.runId, state.subject);
      if (this.drafts.get(key)?.compose.trim() === message) {
        this.drafts.delete(key);
      }
    } else if (first && this.current.value?.runId === state.runId && this.current.value.subject === state.subject) {
      this.started = false;
    }
    return sent;
  }

  public async stop(): Promise<void> {
    const state = this.current.value;
    if (state !== null) {
      await this.call(state.runId, state.subject, () => this.api.stopBuddy(state.runId, state.subject));
    }
  }

  /** Finish review: done at once, on the server, whatever the model does. */
  public async finish(): Promise<boolean> {
    const state = this.current.value;
    return state !== null && this.call(state.runId, state.subject, () => this.api.finishBuddy(state.runId, state.subject));
  }

  public async decide(proposal: string, decision: 'log' | 'decline'): Promise<void> {
    const state = this.current.value;
    if (state !== null) {
      await this.call(state.runId, state.subject, () => this.api.decideProposal(state.runId, state.subject, proposal, decision));
    }
  }

  public async updateFix(id: string, patch: FixPatch): Promise<boolean> {
    const state = this.current.value;
    return state !== null && this.call(state.runId, state.subject, () => this.api.updateFix(state.runId, state.subject, id, patch));
  }

  public async removeFix(id: string): Promise<boolean> {
    const state = this.current.value;
    return state !== null && this.call(state.runId, state.subject, () => this.api.removeFix(state.runId, state.subject, id));
  }

  /** Save to project file: a pipeline fix's change into the project's own file. The file written, or undefined (the failure is shown). */
  public async saveFixToProject(id: string): Promise<string | undefined> {
    const state = this.current.value;
    if (state === null) {
      return undefined;
    }
    try {
      return (await this.api.saveFixToProject(state.runId, state.subject, id)).file;
    } catch (error) {
      this.dispatchFor(state.runId, state.subject, { type: 'failed', message: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  public dismissFailure(): void {
    this.dispatch({ type: 'dismiss' });
  }

  /** Runs a call; its answer (the new view) is folded in, a failure shown. True when it worked. */
  private async call(runId: string, subject: string, work: () => Promise<BuddyView>): Promise<boolean> {
    try {
      const view = await work();
      this.dispatchFor(runId, subject, { type: 'view', view });
      return true;
    } catch (error) {
      this.dispatchFor(runId, subject, { type: 'failed', message: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  private onFrame(runId: string, subject: string, frame: BuddyFrame): void {
    this.dispatchFor(runId, subject, { type: 'frame', frame });
    const review = frame.type === 'comments' ? frame.review : undefined;
    if (review !== undefined) {
      for (const listener of this.reviewListeners) {
        listener(runId, review);
      }
    }
  }

  private dispatch(action: BuddyAction): void {
    const state = this.current.value;
    if (state !== null) {
      this.current.value = this.reducer.reduce(state, action);
    }
  }

  /** Dispatches only while the same subject is open: a late answer for another subject is dropped. */
  private dispatchFor(runId: string, subject: string, action: BuddyAction): void {
    const state = this.current.value;
    if (state?.runId === runId && state.subject === subject) {
      this.current.value = this.reducer.reduce(state, action);
    }
  }
}
