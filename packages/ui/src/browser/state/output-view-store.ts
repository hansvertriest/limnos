/**
 * @mechanic output-view-store
 * @responsibility Hold the open step output in the browser: its content, its state, the How it was made tab, its line comments and overall comment, and its viewed mark.
 * @hides A reducer behind a small reactive store (Preact signals). Hides loading an output and the node's provenance once per node, the output and How it was made tabs, the line a comment is being written on (a tap on the gutter on a phone), saving comments and viewed marks through the API and applying the step buddy stream's `comments` frames so another tab or device stays current, and turning failed calls into one message.
 * @interface open(runId, listed node, output?), retry(), close(); setTab(output | making), setViewed(viewed); a listener hears each saved step review; the `state` signal. Line comments, the overall comment and ask(line comment) come with the comments step.
 * @dependsOn ui-api-client, ui-api-contract, output-view-state, output-presentation
 * @rejected Putting the open output in review-store: the picker and the buddy follow the subject, while comments, tabs and content belong only to the output pane, and would re-render the picker on every keystroke.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import type { UiApiClient } from '../api/ui-api-client';
import type { NodeOutput, OutputReview, StepProvenance, StepReviewNode } from '../../contract/ui-api-contract';
import { outputState } from '../presentation/output-presentation';
import { OutputViewReducer } from './output-view-reducer';
import type { OutputViewAction } from './output-view-reducer';
import type { OutputTab, OutputViewState } from './output-view-state';

/** Hears every step review this store saved, so the picker's ticks and progress follow (review-store). */
export type StepReviewListener = (review: OutputReview) => void;

/** The open step output, folded by {@link OutputViewReducer}. Outputs are cached by hash, provenance by node. */
export class OutputViewStore {
  private readonly current = signal<OutputViewState | null>(null);
  private readonly reducer = new OutputViewReducer();
  private readonly outputs = new Map<string, NodeOutput>();
  private readonly provenances = new Map<string, StepProvenance>();
  /** What is shown: the output's cache key (or its state), so showing it again is a no-op. */
  private shownKey: string | null = null;
  private provenanceKey: string | null = null;
  private generation = 0;

  constructor(
    private readonly api: Pick<UiApiClient, 'readOutput' | 'getStepProvenance' | 'setStepViewed'>,
    private readonly onReview: StepReviewListener = () => undefined,
  ) {}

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

  private async loadOutput(generation: number, runId: string, path: string, name: string): Promise<void> {
    try {
      const content = await this.api.readOutput(runId, path, name);
      this.outputs.set(outputKey(runId, path, name, content.hash), content);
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
