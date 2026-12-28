/**
 * @entity output-view-state
 * @holds The browser's state of the open step output: run, step-path and output name, its state (loading, ready, output missing, no outputs, didn't run), its text, type and hash, the render plan, the tab (output or How it was made) and the provenance once loaded, the output review (line comments, overall comment, viewed), the line a comment is being written on, and the last error.
 * @invariant Changed only by output-view-store's reducer.
 * @dependsOn ui-api-contract, output-presentation
 */
import type { NodeOutput, OutputLineComment, StepProvenance } from '../../contract/ui-api-contract';
import type { OutputAvailability, OutputPlan } from '../presentation/output-presentation';

/** What the output pane shows: the output, or why it can't (output-presentation words the last four). */
export type OutputStatus = 'loading' | 'ready' | 'error' | Exclude<OutputAvailability['kind'], 'ready'>;

export type OutputTab = 'output' | 'making';

export interface OutputViewState {
  readonly runId: string;
  /** The node's storage step-path. */
  readonly path: string;
  readonly label: string;
  /** The output's name; null for a node without outputs. */
  readonly output: string | null;
  readonly status: OutputStatus;
  /** Why it can't show the output, for the four states that say so. */
  readonly words: { readonly title: string; readonly text: string } | null;
  /** The output as read, with its type and hash. */
  readonly content: NodeOutput | null;
  readonly plan: OutputPlan | null;
  readonly tab: OutputTab;
  /** How the node's outputs were made, once loaded (once per node). */
  readonly provenance: StepProvenance | null;
  readonly provenanceError: string | null;
  /** Marked viewed at its current hash. */
  readonly viewed: boolean;
  /** The step's line comments, on every output of the node (the pane shows the open output's); empty until the review is in. */
  readonly comments: readonly OutputLineComment[];
  /** The step's one overall comment ('' for none). */
  readonly overall: string;
  /** The output review of the node has loaded (or come in on the buddy stream). */
  readonly reviewLoaded: boolean;
  /** The source line a new comment is being written on (a gutter click or tap); null when none. */
  readonly commentLine: number | null;
  /** The last call that failed (a load, a viewed mark, a comment), as one message. */
  readonly error: string | null;
}
