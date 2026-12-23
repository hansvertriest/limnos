/**
 * @entity run-request
 * @holds What a client asks for. New run: pipeline (or its path), input values, repo paths by name, optional `to` step. Rerun: parent run id, `from` (a step-path), `snapshot` flag, optional pipeline path, input overrides for steps from the point on, optional `to`.
 * @invariant A rerun carries no repo paths: it always uses the parent's repos.
 * @dependsOn pipeline
 */
import type { Pipeline } from '../pipeline/pipeline.js';

/** A request for a new run. The rerun form arrives with the rerun planner. */
export interface RunRequest {
  /** A loaded pipeline, or the path of a pipeline file (relative to the project root). */
  readonly pipeline: Pipeline | string;
  /** Values of file and text inputs by name. A file value is a path relative to the project root. */
  readonly inputs?: Readonly<Record<string, string>>;
  /** Source repo paths by repo name, relative to the project root. */
  readonly repos?: Readonly<Record<string, string>>;
  /** Stop the run after this top-level step. */
  readonly to?: string;
}
