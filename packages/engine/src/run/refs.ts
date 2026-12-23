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
