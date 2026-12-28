/**
 * @entity run-request
 * @holds What a client asks for. New run: pipeline (or its path), input values, repo paths by name, optional `to` step, optional `pauseAfter` (user form `step[:slice]`). Rerun: parent run id, `from` (a step-path), `snapshot` flag, optional pipeline path or pipeline folder (laid out like a snapshot), input overrides for steps from the point on, optional `to`, optional `pauseAfter`, `mode` (reforge, the default, or patch), and new extra context (text and/or file paths).
 * @invariant A rerun carries no repo paths: it always uses the parent's repos.
 * @dependsOn pipeline, step-path
 */
import type { Pipeline } from '../pipeline/pipeline.js';
import type { RerunMode } from './run.js';
import type { StepPath } from '../step-path/step-path.js';

/** A request for a new run. */
export interface RunRequest {
  /** A loaded pipeline, or the path of a pipeline file (relative to the project root). */
  readonly pipeline: Pipeline | string;
  /** Values of file and text inputs by name. A file value is a path relative to the project root. */
  readonly inputs?: Readonly<Record<string, string>>;
  /** Source repo paths by repo name, relative to the project root. */
  readonly repos?: Readonly<Record<string, string>>;
  /** Stop the run after this top-level step. */
  readonly to?: string;
  /** Pause once this node has finished: a top-level step, a whole stack or a slice (`build:03`, `build:auth-api`); before `to`. */
  readonly pauseAfter?: string;
}

/**
 * A request for a rerun: a new run that reuses its parent up to `from` and runs again from there.
 * It carries no repo paths: it always uses the parent's repos.
 * @entity run-request
 */
export interface RerunRequest {
  /** The parent run's id. */
  readonly parent: string;
  /** The point: a top-level step (`build`) or a slice of a stack step (`build:03`, `build:auth-api`). */
  readonly from: StepPath;
  /** Rerun with the parent's pipeline snapshot instead of the files on disk now. */
  readonly snapshot?: boolean;
  /** Another pipeline file (relative to the project root) instead of the parent's. */
  readonly pipeline?: string;
  /**
   * A folder laid out like a run's snapshot (`pipeline.yaml` plus every referenced file at its
   * project-relative path), relative to the project root: the pipeline is loaded from it and its
   * instructions and `file:` context resolve inside it. Excludes `snapshot` and `pipeline`.
   */
  readonly pipelineDir?: string;
  /** Overrides of file and text input values; they only affect the steps that run again. */
  readonly inputs?: Readonly<Record<string, string>>;
  /** Stop the rerun after this top-level step. */
  readonly to?: string;
  /** Pause once this node has finished (`step[:slice]`): at or after `from`, before `to`. */
  readonly pauseAfter?: string;
  /** `reforge` (the default) runs the nodes from the point again from scratch; `patch` changes their previous result. */
  readonly mode?: RerunMode;
  /** New extra context for the agent steps that run again; the parent's is inherited. */
  readonly extraContext?: ExtraContextRequest;
}

/**
 * The user's new extra context for a rerun.
 * @entity run-request
 */
export interface ExtraContextRequest {
  readonly texts?: readonly string[];
  /**
   * Files, relative to the project root. A file given as `{ path, source }` records `source` as
   * where it came from instead of its path: a client that stages an upload in a temp folder names
   * it `upload:<original name>`, since the temp path means nothing once it is gone.
   */
  readonly files?: readonly ExtraContextFile[];
}

/**
 * One extra-context file of a rerun request: a project-relative path, or that path plus the source
 * to record for it.
 * @entity run-request
 */
export type ExtraContextFile = string | { readonly path: string; readonly source: string };
