/**
 * @mechanic buddy-view-store
 * @responsibility Hold one PR's Review Buddy in the browser: follow its stream, start it when the review opens, send messages (the PR is the context), answer fix cards, edit and remove fixes, and expose whether the review is done.
 * @hides A reducer behind a small reactive store (Preact signals). Hides the buddy stream (snapshot, entries, reply deltas, status, fixes), asking the server to greet once per PR, building the context of a message (the finding asked about), the overlay's open/collapsed state (open by default only on a screen of at least 1280 px, then as the user left it) and tab, and turning failed calls into one message the overlay shows.
 * @interface open(runId, repo), close(); send(), stop(), finish(), decide(proposal, decision), updateFix(id, patch), removeFix(id), saveFixToProject(id) → the project file written; setOpen, setTab, compose(text), ask(finding?); the `state`, `done` and `fixes` signals.
 * @dependsOn ui-api-client, ui-api-contract, buddy-view-state
 * @rejected Reply text in component state: the review head (fix count, done) and the voice conversation read the same conversation.
 */
import { computed, signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import type { BuddyView, FixPatch, ReviewFix } from '../../contract/ui-api-contract';
import type { UiApiClient } from '../api/ui-api-client';
import { BuddyReducer, buddyContext, fixesOf, reviewDone } from './buddy-reducer';
import type { BuddyAction } from './buddy-reducer';
import type { BuddyState } from './buddy-state';

export type BuddyApi = Pick<UiApiClient, 'startBuddy' | 'sendBuddy' | 'stopBuddy' | 'finishBuddy' | 'decideProposal' | 'updateFix' | 'removeFix' | 'saveFixToProject' | 'streamBuddy'>;

/** From this width the open overlay has a gutter of its own next to the review; below it, it starts as the pill. */
export const WIDE_PX = 1280;

function wideScreen(): boolean {
  return globalThis.matchMedia?.(`(min-width: ${WIDE_PX}px)`).matches ?? true;
}

/** The Review Buddy of the open PR, folded by {@link BuddyReducer}. */
export class BuddyStore {
  private readonly current = signal<BuddyState | null>(null);
  private readonly reducer = new BuddyReducer();
  private readonly doneState = computed(() => reviewDone(this.current.value));
  private readonly fixesState = computed(() => fixesOf(this.current.value));
  private unsubscribe: (() => void) | undefined;
  /**
   * Whether the user collapsed (true) or opened (false) the overlay; kept across PRs, so switching repos
   * doesn't pop it open again. Until they choose, it opens only on a wide screen.
   */
  private collapsed: boolean | undefined;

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

  /** Follows a PR's buddy and asks it to greet (once per PR, the server decides); a no-op when it is already open. */
  public open(runId: string, repo: string): void {
    const state = this.current.value;
    if (state?.runId === runId && state.repo === repo) {
      return;
    }
    this.close();
    this.current.value = this.reducer.initial(runId, repo, this.collapsed === undefined ? this.wide() : !this.collapsed);
    this.unsubscribe = this.api.streamBuddy(runId, repo, frame => this.dispatchFor(runId, repo, { type: 'frame', frame }));
    void this.call(runId, repo, () => this.api.startBuddy(runId, repo));
  }

  public close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.current.value = null;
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

  /** Opens the chat about the review's selection, and a finding when one is given (the "ask buddy" buttons). */
  public ask(finding: string | null = null): void {
    this.collapsed = false;
    this.dispatch({ type: 'ask', finding });
  }

  /** Sends what was typed (or `text`). The voice conversation sends its transcript here, with `voice`. */
  public async send(text?: string, options: { readonly voice?: boolean } = {}): Promise<boolean> {
    const state = this.current.value;
    const message = (text ?? state?.compose ?? '').trim();
    if (state === null || message === '') {
      return false;
    }
    const context = buddyContext(state);
    const sent = await this.call(state.runId, state.repo, () => this.api.sendBuddy(state.runId, state.repo, message, context, options.voice === true));
    if (sent) {
      this.dispatchFor(state.runId, state.repo, { type: 'sent' });
    }
    return sent;
  }

  public async stop(): Promise<void> {
    const state = this.current.value;
    if (state !== null) {
      await this.call(state.runId, state.repo, () => this.api.stopBuddy(state.runId, state.repo));
    }
  }

  /** Finish review: done at once, on the server, whatever the model does. */
  public async finish(): Promise<boolean> {
    const state = this.current.value;
    return state !== null && this.call(state.runId, state.repo, () => this.api.finishBuddy(state.runId, state.repo));
  }

  public async decide(proposal: string, decision: 'log' | 'decline'): Promise<void> {
    const state = this.current.value;
    if (state !== null) {
      await this.call(state.runId, state.repo, () => this.api.decideProposal(state.runId, state.repo, proposal, decision));
    }
  }

  public async updateFix(id: string, patch: FixPatch): Promise<boolean> {
    const state = this.current.value;
    return state !== null && this.call(state.runId, state.repo, () => this.api.updateFix(state.runId, state.repo, id, patch));
  }

  public async removeFix(id: string): Promise<void> {
    const state = this.current.value;
    if (state !== null) {
      await this.call(state.runId, state.repo, () => this.api.removeFix(state.runId, state.repo, id));
    }
  }

  /** Save to project file: a pipeline fix's change into the project's own file. The file written, or undefined (the failure is shown). */
  public async saveFixToProject(id: string): Promise<string | undefined> {
    const state = this.current.value;
    if (state === null) {
      return undefined;
    }
    try {
      return (await this.api.saveFixToProject(state.runId, state.repo, id)).file;
    } catch (error) {
      this.dispatchFor(state.runId, state.repo, { type: 'failed', message: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  public dismissFailure(): void {
    this.dispatch({ type: 'dismiss' });
  }

  /** Runs a call; its answer (the new view) is folded in, a failure shown. True when it worked. */
  private async call(runId: string, repo: string, work: () => Promise<BuddyView>): Promise<boolean> {
    try {
      const view = await work();
      this.dispatchFor(runId, repo, { type: 'view', view });
      return true;
    } catch (error) {
      this.dispatchFor(runId, repo, { type: 'failed', message: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  private dispatch(action: BuddyAction): void {
    const state = this.current.value;
    if (state !== null) {
      this.current.value = this.reducer.reduce(state, action);
    }
  }

  /** Dispatches only while the same PR is open: a late answer for another PR is dropped. */
  private dispatchFor(runId: string, repo: string, action: BuddyAction): void {
    const state = this.current.value;
    if (state?.runId === runId && state.repo === repo) {
      this.current.value = this.reducer.reduce(state, action);
    }
  }
}
