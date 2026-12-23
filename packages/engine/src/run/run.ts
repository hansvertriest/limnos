/**
 * @entity run
 * @holds A run's record (run.json): formatVersion, id (`20261223-1412-a3f`), pipeline name, input values, repo bindings, parent + from (reruns), to, status (running, succeeded, failed), timings, cost and token totals, warnings (e.g. changed earlier steps). A list view uses a summary of it (id, pipeline, status, parent, duration, cost).
 * @invariant formatVersion is written on every run; readers refuse a format they don't know.
 * @invariant A parent run is never changed by its reruns.
 * @invariant Status is written after every state change, so a crashed run is still readable.
 * @dependsOn repo-binding, step-path, step-run
 */
import type { RepoBinding } from './repo-binding.js';
import type { StepRun, TokenUsage } from './step-run.js';

/** The version of the `runs/<id>/` layout this engine writes and reads. */
export const RUN_FORMAT_VERSION = 1;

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
  readonly to?: string;
  readonly status: RunStatus;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly costUsd: number;
  readonly tokens: TokenUsage;
  readonly error?: string;
  readonly warnings: readonly string[];
}

/** @entity run */
export type RunStatus = 'running' | 'succeeded' | 'failed';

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
  readonly status: RunStatus;
  readonly parent?: string;
  readonly startedAt: string;
  readonly durationMs?: number;
  readonly costUsd: number;
}

/**
 * A run with the state of every node, in run order.
 * @entity run
 */
export interface RunDetails {
  readonly run: Run;
  readonly steps: readonly StepRun[];
}

/** Narrows a run to its list view. */
export function summarize(run: Run): RunSummary {
  return {
    id: run.id,
    pipeline: run.pipeline,
    status: run.status,
    ...run.parent !== undefined ? { parent: run.parent } : {},
    startedAt: run.startedAt,
    ...run.durationMs !== undefined ? { durationMs: run.durationMs } : {},
    costUsd: run.costUsd,
  };
}
