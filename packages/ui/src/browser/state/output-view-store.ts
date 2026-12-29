/**
 * @mechanic output-view-store
 * @responsibility Hold the open step output in the browser: its content, its state, the How it was made tab, its line comments and overall comment, and its viewed mark.
 * @hides A reducer behind a small reactive store (Preact signals). Hides loading an output and the node's provenance once per node, the output and How it was made tabs, the line a comment is being written on (a tap on the gutter on a phone), saving comments and viewed marks through the API and applying the step buddy stream's `comments` frames so another tab or device stays current, and turning failed calls into one message.
 * @interface open(runId, listed node, output?), retry(), close(); setTab(output | making), setViewed(viewed); startComment(line), cancelComment(), saveComment(text), editComment(id, text), removeComment(id), setOverall(text); ask(line?, comment id?) opens the step's buddy about the output shown; dismiss(); a listener hears each step review saved here or relayed by the step buddy; the `state` signal.
 * @dependsOn ui-api-client, ui-api-contract, output-view-state, output-presentation, buddy-view-store
 * @rejected Putting the open output in review-store: the picker and the buddy follow the subject, while comments, tabs and content belong only to the output pane, and would re-render the picker on every keystroke.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import type { UiApiClient } from '../api/ui-api-client';
import { subjectKey } from '../../contract/ui-api-contract';
import type { NodeOutput, OutputReview, StepProvenance, StepReviewNode } from '../../contract/ui-api-contract';
import type { BuddyStore } from './buddy-store';
import { outputState } from '../presentation/output-presentation';
import { OutputViewReducer } from './output-view-reducer';
import type { OutputViewAction } from './output-view-reducer';
import type { OutputTab, OutputViewState } from './output-view-state';

/** Hears every step review this store saved, so the picker's ticks and progress follow (review-store). */
export type StepReviewListener = (review: OutputReview) => void;

/** What this store needs of the step's Review Buddy: open it on the step, ask about a line or comment, hear its relayed reviews. */
export type StepBuddy = Pick<BuddyStore, 'open' | 'ask' | 'onStepReview'>;

const NO_BUDDY: StepBuddy = { open: () => undefined, ask: () => undefined, onStepReview: () => () => undefined };

type ReviewApi = Pick<UiApiClient, 'getStepReview' | 'addStepComment' | 'updateStepComment' | 'removeStepComment' | 'setStepOverall'>;

/** The open step output, folded by {@link OutputViewReducer}. Outputs are cached by hash, provenance by node. */
export class OutputViewStore {
  private readonly current = signal<OutputViewState | null>(null);
  private readonly reducer = new OutputViewReducer();
  private readonly outputs = new Map<string, NodeOutput>();
  private readonly provenances = new Map<string, StepProvenance>();
  /** What is shown: the output's cache key (or its state), so showing it again is a no-op. */
  private shownKey: string | null = null;
  private provenanceKey: string | null = null;
  /** The node whose review was asked for, so it loads once per node. */
  private reviewKey: string | null = null;
  private generation = 0;

  constructor(
    private readonly api: Pick<UiApiClient, 'readOutput' | 'getStepProvenance' | 'setStepViewed'> & ReviewApi,
    private readonly onReview: StepReviewListener = () => undefined,
    private readonly buddy: StepBuddy = NO_BUDDY,
  ) {
    this.buddy.onStepReview((runId, review) => {
      if (this.current.value?.runId === runId) {
        this.dispatch({ type: 'review', review });
      }
      this.onReview(review);
    });
  }

  public get state(): ReadonlySignal<OutputViewState | null> {
    return this.current;
  }

  /**
   * Shows one output of a listed node (none: its first). Called whenever the picker's entry may have
   * changed: a new hash reads the output again, a new viewed mark only moves the toggle.
   */
  public open(runId: string, node: StepReviewNode, outputName?: string): void {
    const output = node.outputs.find(o => o.name === outputName) ?? node.outputs[0];
    const availability = outputState(node, output);
    const key = [runId, node.path, output?.name ?? '', availability.kind === 'ready' ? output?.hash ?? '?' : availability.kind].join('\0');
    if (key === this.shownKey) {
      if (this.current.value !== null && this.current.value.viewed !== (output?.viewed ?? false)) {
        this.dispatch({ type: 'viewed', viewed: output?.viewed ?? false });
      }
      return;
    }
    this.shownKey = key;
    this.generation += 1;
    const generation = this.generation;
    const cached = output?.hash === undefined ? undefined : this.outputs.get(outputKey(runId, node.path, output.name, output.hash));
    this.dispatch({
      type: 'open', runId, path: node.path, label: node.label, output: output?.name ?? null, availability,
      viewed: output?.viewed ?? false, content: cached ?? null,
    });
    if (availability.kind === 'ready' && cached === undefined && output !== undefined) {
      void this.loadOutput(generation, runId, node.path, output.name);
    }
    if (availability.kind !== 'didnt-run') {
      this.loadProvenance(runId, node);
    }
    this.loadReview(runId, node.path);
  }

  /** Reads the output shown again (the Retry of a failed load). */
  public retry(): void {
    const state = this.current.value;
    if (state?.status !== 'error' || state.output === null) {
      return;
    }
    this.generation += 1;
    this.dispatch({ type: 'open', runId: state.runId, path: state.path, label: state.label, output: state.output, availability: { kind: 'ready' }, viewed: state.viewed, content: null });
    void this.loadOutput(this.generation, state.runId, state.path, state.output);
  }

  public close(): void {
    this.generation += 1;
    this.shownKey = null;
    this.provenanceKey = null;
    this.reviewKey = null;
    this.current.value = null;
  }

  public setTab(tab: OutputTab): void {
    this.dispatch({ type: 'tab', tab });
  }

  /** Marks the output shown viewed (or not) at once, then saves it; a failed save puts the mark back. */
  public async setViewed(viewed: boolean): Promise<void> {
    const state = this.current.value;
    if (state === null || state.output === null || state.status !== 'ready') {
      return;
    }
    const generation = this.generation;
    this.dispatch({ type: 'viewed', viewed });
    try {
      const review = await this.api.setStepViewed(state.runId, state.path, { output: state.output, viewed });
      this.onReview(review);
    } catch (error) {
      if (generation === this.generation) {
        this.dispatch({ type: 'viewed', viewed: !viewed });
        this.dispatch({ type: 'failed', message: `Couldn't save the viewed mark: ${messageOf(error)}` });
      }
    }
  }

  /** Opens a composer on a source line of the output shown (only where it takes a comment). */
  public startComment(line: number): void {
    this.dispatch({ type: 'comment-line', line });
  }

  public cancelComment(): void {
    this.dispatch({ type: 'comment-line', line: null });
  }

  /** Saves the comment being written; the composer stays open with its text when the save fails. */
  public async saveComment(text: string): Promise<boolean> {
    const state = this.current.value;
    const body = text.trim();
    if (state === null || state.output === null || state.commentLine === null || body === '') {
      return false;
    }
    const { output, commentLine: line } = state;
    const saved = await this.save(state, 'Couldn\'t save the comment', () => this.api.addStepComment(state.runId, state.path, { output, line, text: body }));
    if (saved && this.current.value?.commentLine === line) {
      this.dispatch({ type: 'comment-line', line: null });
    }
    return saved;
  }

  public editComment(id: string, text: string): Promise<boolean> {
    const state = this.current.value;
    const body = text.trim();
    if (state === null || body === '') {
      return Promise.resolve(false);
    }
    return this.save(state, 'Couldn\'t save the comment', () => this.api.updateStepComment(state.runId, state.path, id, { text: body }));
  }

  public removeComment(id: string): Promise<boolean> {
    const state = this.current.value;
    if (state === null) {
      return Promise.resolve(false);
    }
    return this.save(state, 'Couldn\'t remove the comment', () => this.api.removeStepComment(state.runId, state.path, id));
  }

  /** Saves the step's overall comment ('' clears it); an unchanged text is not saved. */
  public setOverall(text: string): Promise<boolean> {
    const state = this.current.value;
    const body = text.trim();
    if (state === null || body === state.overall) {
      return Promise.resolve(false);
    }
    return this.save(state, 'Couldn\'t save the overall comment', () => this.api.setStepOverall(state.runId, state.path, { text: body }));
  }

  /** Opens the step's buddy on the output shown, about a line or one of its comments when given. */
  public ask(line?: number, commentId?: string): void {
    const state = this.current.value;
    if (state === null) {
      return;
    }
    this.buddy.open(state.runId, subjectKey({ kind: 'step', path: state.path }));
    this.buddy.ask({
      ...state.output === null ? {} : { output: state.output },
      ...line === undefined ? {} : { line },
      ...commentId === undefined ? {} : { comment: commentId },
    });
  }

  /** Clears the last error. */
  public dismiss(): void {
    this.dispatch({ type: 'dismiss' });
  }

  /** One review write: fold the review it returns and tell the listener, or say why it failed. */
  private async save(state: OutputViewState, failure: string, write: () => Promise<OutputReview>): Promise<boolean> {
    try {
      const review = await write();
      if (this.current.value?.runId === state.runId) {
        this.dispatch({ type: 'review', review });
      }
      this.onReview(review);
      return true;
    } catch (error) {
      if (this.current.value?.runId === state.runId && this.current.value.path === state.path) {
        this.dispatch({ type: 'failed', message: `${failure}: ${messageOf(error)}` });
      }
      return false;
    }
  }

  /** The node's output review, once per node; the buddy stream and the writes keep it current after. */
  private loadReview(runId: string, path: string): void {
    const key = [runId, path].join('\0');
    if (key === this.reviewKey) {
      return;
    }
    this.reviewKey = key;
    this.api.getStepReview(runId, path).then(review => {
      if (this.reviewKey === key) {
        this.dispatch({ type: 'review', review });
      }
    }, (error: unknown) => {
      if (this.reviewKey === key) {
        this.dispatch({ type: 'failed', message: `Couldn't load the comments: ${messageOf(error)}` });
      }
    });
  }

  private async loadOutput(generation: number, runId: string, path: string, name: string): Promise<void> {
    try {
      const content = await this.api.readOutput(runId, path, name);
      if (content.hash !== undefined) {
        this.outputs.set(outputKey(runId, path, name, content.hash), content);
      }
      if (generation === this.generation) {
        this.dispatch({ type: 'loaded', content });
      }
    } catch (error) {
      if (generation === this.generation) {
        this.dispatch({ type: 'load-failed', message: messageOf(error) });
      }
    }
  }

  /** The node's provenance, once per node and status (a node that ran again has new numbers). */
  private loadProvenance(runId: string, node: StepReviewNode): void {
    const key = [runId, node.path, node.status].join('\0');
    if (key === this.provenanceKey) {
      return;
    }
    this.provenanceKey = key;
    const cached = this.provenances.get(key);
    if (cached !== undefined) {
      this.dispatch({ type: 'provenance', provenance: cached });
      return;
    }
    this.api.getStepProvenance(runId, node.path).then(provenance => {
      this.provenances.set(key, provenance);
      if (this.provenanceKey === key) {
        this.dispatch({ type: 'provenance', provenance });
      }
    }, (error: unknown) => {
      if (this.provenanceKey === key) {
        this.dispatch({ type: 'provenance-failed', message: messageOf(error) });
      }
    });
  }

  private dispatch(action: OutputViewAction): void {
    this.current.value = this.reducer.reduce(this.current.value, action);
  }
}

function outputKey(runId: string, path: string, name: string, hash: string): string {
  return [runId, path, name, hash].join('\0');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
