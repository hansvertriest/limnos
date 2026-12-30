/**
 * @entity repo-binding
 * @holds One repo of a run: name, the source repo's path, base (the ref the run started from as given: the run's override, else the pipeline's `base`), base commit SHA, its worktree path in the run workspace, its run branch (`limnos/<run-id>/run`).
 * @invariant Fixed when the run starts; a rerun copies its parent's bindings (same names, same paths).
 * @invariant The source checkout is never modified; all work happens in the worktree.
 */
export interface RepoBinding {
  readonly name: string;
  /** Absolute path of the source repo. */
  readonly path: string;
  /** The ref the run started from, as given (the run's override, else the pipeline's `base`); never resolved again: `baseSha` is the commit. */
  readonly base: string;
  readonly baseSha: string;
  /** Absolute path of the repo's worktree in the run workspace. */
  readonly worktree: string;
  /** The run branch, `limnos/<run-id>/run`; slice branches sit next to it as `limnos/<run-id>/<slice-key>` (git can't nest a branch under another branch). */
  readonly branch: string;
}

/** A repo as the input binder resolves it, before the run (and so its worktree) exists. */
export type RepoSource = Omit<RepoBinding, 'worktree' | 'branch'>;
