/**
 * @entity repo-branches
 * @holds Exported engine type: the branches one repository offers as a base: its top-level path, its current branch (none when detached), its local branch names and its remote-tracking branch names (`origin/feature-x`), each list newest commit first.
 * @invariant Local and remote lists never repeat a name within themselves; symbolic refs such as `origin/HEAD` are not listed.
 * @invariant It is a suggestion list only: a base is valid when git resolves it, listed or not.
 */
export interface RepoBranches {
  /** The repository's top-level folder (absolute). */
  readonly path: string;
  /** The branch the source checkout is on, absent when HEAD is detached. */
  readonly current?: string;
  /** Local branch names, newest commit first. */
  readonly local: readonly string[];
  /** Remote-tracking branch names (`origin/feature-x`), newest commit first. */
  readonly remote: readonly string[];
}
