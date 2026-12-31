/**
 * @entity run
 * @holds A run's record (run.json): formatVersion (4), id (`20261223-1412-a3f`), pipeline name, input values, repo bindings, parent + from + mode (reruns), extra context (entries with their targets), to, status (running, paused, succeeded, failed), for a paused run the node it paused before, timings, cost and token totals, warnings (the engine's own: e.g. changed earlier steps, dropped slices, inherited extra-context targets that match nothing), `stepWarnings` (the steps' own warnings, each its node's path and message, reused nodes' included), and the owner (pid and host of the process that executes it). A list view uses a summary of it (id, pipeline, the scoping doc's name, status, mode, parent, duration, cost, the step-warning count); the summary and the details also carry the run's pending pause request, read from its file.
 * @invariant formatVersion is written on every run; readers refuse a format they don't know.
 * @invariant A parent run is never changed by its reruns.
 * @invariant Status is written after every state change, so a crashed run is still readable.
 * @invariant No layout change for base overrides: run.json already records each repo binding's base and base SHA; formatVersion stays 4.
 * @dependsOn repo-binding, step-path, step-run, extra-context, pause-request, run-id
 */
import type { ExtraContextEntry } from './extra-context.js';
import type { PauseRequest } from './pause-request.js';
import type { RepoBinding } from './repo-binding.js';
import { scopingDocName } from './run-id.js';
import type { StepRun, TokenUsage } from './step-run.js';

/** The version of the `runs/<id>/` layout this engine writes and reads. */
export const RUN_FORMAT_VERSION = 4;

/** Older layout versions this engine still reads (a v1 run reads as a reforge without extra context, a v2 or v3 run's extra context as run-wide). */
export const READABLE_FORMAT_VERSIONS: readonly number[] = [1, 2, 3, RUN_FORMAT_VERSION];

export interface Run {
  readonly formatVersion: number;
  readonly id: string;
  readonly pipeline: string;
  /** The pipeline file the run was started from (absolute). The snapshot lives in `pipeline/`. */
  readonly pipelineFile: string;
  readonly inputs: Readonly<Record<string, InputValue>>;
  readonly repos: Readonly<Record<string, RepoBinding>>;
  readonly parent?: string;
  /** The rerun point in user form, e.g. `build:03`. */
  readonly from?: string;
  /** Reruns: how the nodes from the point run again. */
  readonly mode?: RerunMode;
  /** The user's extra context, inherited entries first; empty for a run without any. */
  readonly extraContext: readonly ExtraContextEntry[];
  readonly to?: string;
  readonly status: RunStatus;
  readonly startedAt: string;
  readonly finishedAt?: string;
  /** Once finished: how long the run executed; while paused, how long it executed so far (time spent paused is not counted). */
  readonly durationMs?: number;
  /** A paused run: the node it resumes with, in storage form (`build/02-api/implement`). */
  readonly pausedBefore?: string;
  /** A paused run: when it paused. */
  readonly pausedAt?: string;
  readonly costUsd: number;
  readonly tokens: TokenUsage;
  readonly error?: string;
  /** The engine's own warnings (changed reused steps, dropped slices, …); a step's own warnings are in `stepWarnings`. */
  readonly warnings: readonly string[];
  /** The steps' own warnings, in the order they were given; reused nodes' warnings included. Absent when there are none. */
  readonly stepWarnings?: readonly StepWarning[];
  /** The process that executes the run; absent in runs written before it was recorded. */
  readonly owner?: RunOwner;
}

/**
 * One step's own warning in `run.json`: the node's step-path in storage form and the warning as kept.
 * @entity run
 */
export interface StepWarning {
  readonly path: string;
  readonly message: string;
}

/**
 * The process that executes a run: its pid on its host. Lets a client tell a run whose process
 * died (it stays `running`) from one that still runs.
 * @entity run
 */
export interface RunOwner {
  readonly pid: number;
  readonly host: string;
}

/**
 * How a rerun runs the nodes from its point: `reforge` runs them again from scratch, `patch`
 * changes their previous result.
 * @entity run
 */
export type RerunMode = 'reforge' | 'patch';

/**
 * `paused`: stopped between nodes at the user's request; its remaining nodes are `pending` and
 * `resumeRun` continues it in place.
 * @entity run
 */
export type RunStatus = 'running' | 'paused' | 'succeeded' | 'failed';

/**
 * Who is taking a paused run up right now (`claim.json`): a resume or a cancel holds it from
 * reading the run until it has written the run's new status, so only one of them acts on it.
 * @entity run
 */
export interface RunClaim extends RunOwner {
  readonly claimedAt: string;
}

/**
 * The bound value of a file or text input. A file input points at its copy in `inputs/`.
 * @entity run
 */
export type InputValue =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'file'; readonly source: string; readonly path: string };

/** @entity run */
export interface RunSummary {
  readonly id: string;
  readonly pipeline: string;
  /** The scoping doc's name as the user wrote it, without its extension (`Checkout v2`); absent without one. */
  readonly scopingDoc?: string;
  readonly status: RunStatus;
  readonly parent?: string;
  readonly mode?: RerunMode;
  /** Whether the run has extra context. */
  readonly hasExtraContext: boolean;
  readonly startedAt: string;
  readonly durationMs?: number;
  readonly costUsd: number;
  /** A paused run: the node it resumes with. */
  readonly pausedBefore?: string;
  /** How many warnings the run's steps gave (engine warnings not counted). */
  readonly stepWarnings: number;
  /** A running run with a pending plain pause request: it pauses before its next node. */
  readonly pauseRequested?: true;
  /** A running run with a pending targeted pause request: the node it pauses after (user form). */
  readonly pauseAfter?: string;
}

/**
 * A run with the state of every node, in run order.
 * @entity run
 */
export interface RunDetails {
  readonly run: Run;
  readonly steps: readonly StepRun[];
  /** A pending pause request of a running run. */
  readonly pauseRequest?: PauseRequest;
}

/** Narrows a run to its list view. */
export function summarize(run: Run, pauseRequest?: PauseRequest): RunSummary {
  const pending = run.status === 'running' ? pauseRequest : undefined;
  const doc = scopingDocName(run.id, run.inputs);
  return {
    id: run.id,
    pipeline: run.pipeline,
    ...doc !== undefined ? { scopingDoc: doc } : {},
    status: run.status,
    ...run.parent !== undefined ? { parent: run.parent } : {},
    ...run.mode !== undefined ? { mode: run.mode } : {},
    hasExtraContext: run.extraContext.length > 0,
    startedAt: run.startedAt,
    ...run.durationMs !== undefined ? { durationMs: run.durationMs } : {},
    costUsd: run.costUsd,
    stepWarnings: run.stepWarnings?.length ?? 0,
    ...run.pausedBefore !== undefined ? { pausedBefore: run.pausedBefore } : {},
    ...pending !== undefined && pending.after === undefined ? { pauseRequested: true as const } : {},
    ...pending?.after !== undefined ? { pauseAfter: pending.after } : {},
  };
}
