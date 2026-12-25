/**
 * @entity rerun-plan
 * @holds Internal. The decision for a rerun: parent run, the pipeline used (current files or the parent's snapshot), the start node, the nodes before it to reuse (the parent's state of each, by storage path), the branch tips to restore per repo, and the parent's repos; the mode and the bound extra context (the parent's entries, then this run's). Fingerprint warnings are not part of it: they need the new run's resolved context, so step-runner compares fingerprints as it reuses each node.
 * @invariant The start node exists in both the parent and the pipeline used; a slice index exists in the reused slice list.
 * @invariant Every reused node succeeded in the parent (or was reused there).
 * @dependsOn run, step-run, step-path, refs, repo-binding, extra-context
 */
import type { BoundExtraContext } from '../run/extra-context.js';
import type { RepoSource } from '../run/repo-binding.js';
import type { RestorePoint } from '../run/refs.js';
import type { RerunMode, Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import type { NodePath } from '../step-path/step-path.js';

export interface RerunPlan {
  readonly parent: Run;
  /** The point in user form, as recorded in the new run (`build:03`). */
  readonly from: string;
  /** The start node, resolved: a top-level step, or a stack step with the first slice to run again. */
  readonly start: NodePath;
  /** The parent's state of every node to reuse, by storage path, in run order. */
  readonly reused: ReadonlyMap<string, StepRun>;
  /** Where each repo's branches stood at the point. */
  readonly restore: RestorePoint;
  /** The parent's repos: same names, paths and base commits. */
  readonly repos: readonly RepoSource[];
  /** Whether the pipeline is the parent's snapshot. */
  readonly snapshot: boolean;
  readonly mode: RerunMode;
  /** The parent's entries (inherited), then this run's new ones (no `addedBy` yet). */
  readonly extraContext: readonly BoundExtraContext[];
}
