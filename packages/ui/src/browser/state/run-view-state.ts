/**
 * @entity run-view-state
 * @holds The browser's state of one open run: the run record, its nodes by step-path in run order with live extras (message count, started at, last event at), refs per repo, owned flag, warnings (the engine's; a step's own warnings live on its node and in `run.stepWarnings`), the pending pause request (plain, or its `after` target) as the snapshot gives it and `PauseRequested` / `PauseCancelled` change it, the last applied sequence number, the selected node and tab, and the follow flag.
 * @invariant Changed only by run-view-store's reducer.
 * @invariant A snapshot always replaces node state; events older than the last applied sequence number are ignored.
 * @dependsOn ui-api-contract
 */
import type { NodeView, Refs, Run, TranscriptEntry } from '../../contract/ui-api-contract';

/** A node with what the live stream adds to it. */
export interface LiveNode extends NodeView {
  /**
   * Agent messages (assistant text and tool calls) of the node's current attempt, counted from the
   * live events. Undefined when the node was already running when the view opened: the messages
   * before that are not in the stream, so a count would be short.
   */
  readonly messageCount: number | undefined;
  /** Time of the node's last event, if one arrived while the view was open. */
  readonly lastEventAt?: string;
}

/** A transcript or log line that arrived as an event, with its sequence number. */
export interface LiveEntry {
  readonly seq: number;
  readonly entry: TranscriptEntry;
}

/** A run warning; one that came as an event also names its node and what changed. */
export interface WarningView {
  readonly message: string;
  readonly path?: string;
  readonly changed?: readonly string[];
}

export interface RunViewState {
  readonly run: Run;
  /** In run order. */
  readonly nodes: readonly LiveNode[];
  readonly refs: Refs | null;
  readonly owned: boolean;
  /** A running run that was asked to pause: it pauses after its current step. */
  readonly pauseRequested: boolean;
  /** A running run's pending target chosen at launch (`build:02`): it pauses once that node has finished; null without one. */
  readonly pauseAfter: string | null;
  readonly warnings: readonly WarningView[];
  /** Slice titles by slice path (`build/02-auth-api`), from SliceStarted. */
  readonly sliceTitles: Readonly<Record<string, string>>;
  /** Live transcript and log lines by node path, since the view opened. */
  readonly live: Readonly<Record<string, readonly LiveEntry[]>>;
  /** The last applied event's sequence number (0 for a polled run). */
  readonly lastSeq: number;
  /** When the run was last seen to change. */
  readonly lastEventAt: string;
  /** A node path, a slice path (`build/02-auth-api`), or null for none yet. */
  readonly selected: string | null;
  /** The selected tab; null means the node's first tab. */
  readonly tab: string | null;
  /** The selection follows the running node until the user picks another one. */
  readonly follow: boolean;
  /** An event named a node the snapshot didn't have: a fresh run view should fill in its label and order. */
  readonly needsRefresh: boolean;
}
