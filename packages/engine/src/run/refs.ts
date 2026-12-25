/**
 * @entity refs
 * @holds Branch state of a run (refs.json), keyed by repo: the run branch and its SHA, and per slice key the slice branch name and SHA.
 * @invariant A repo has a slice entry only if that slice applied to it.
 * @invariant Every recorded SHA exists in that repo, so a rerun can recreate the branch.
 * @dependsOn repo-binding
 */
export type Refs = Readonly<Record<string, RepoRefs>>;

/** @entity refs */
export interface RepoRefs {
  readonly branch: string;
  readonly sha: string;
  /** Slice branches by slice key (`02-auth-api`). */
  readonly slices: Readonly<Record<string, BranchRef>>;
}

/** @entity refs */
export interface BranchRef {
  readonly branch: string;
  readonly sha: string;
}

/**
 * Where each repo stood at a rerun's point: its run branch SHA and, in stack order, the slice
 * branches before the point. The worktree ends on the last one (or the run branch).
 * @entity refs
 */
export type RestorePoint = Readonly<Record<string, RepoRestore>>;

/** @entity refs */
export interface RepoRestore {
  readonly sha: string;
  readonly slices: readonly RestoredSlice[];
}

/** @entity refs */
export interface RestoredSlice {
  /** The slice key, e.g. `02-auth-api`. */
  readonly key: string;
  /** The slice node in storage form, e.g. `build/02-auth-api`. */
  readonly path: string;
  readonly sha: string;
}

/**
 * A node's own commits in one repo: from `from` (exclusive, the head before the node) to `to`
 * (its last commit).
 * @entity refs
 */
export interface CommitRange {
  readonly from: string;
  readonly to: string;
}
