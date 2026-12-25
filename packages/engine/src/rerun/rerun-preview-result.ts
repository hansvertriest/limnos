/**
 * @entity rerun-preview-result
 * @holds Exported type returned by planRerun: the parent, mode, point and pipeline used; one row per node in run order with its action (reuse, run, patch, fresh, skip) and for reused nodes their fingerprint warning with the changed components; per repo the branch tips restored and, in a patch, the commits that will be replayed; the extra context the rerun will carry; and a flag on nodes that depend on a slice list that is regenerated.
 * @invariant Creates no run, branch or file in runs/.
 * @invariant Its warnings equal the real rerun's.
 * @dependsOn rerun-plan, step-path, refs, extra-context, fingerprint, run
 */
import type { FingerprintComponent } from '../fingerprint/fingerprint.js';
import type { RepoRestore } from '../run/refs.js';
import type { RerunMode } from '../run/run.js';

/**
 * What the rerun would do with a node. `reuse`: copied from the parent; `run`: runs again;
 * `skip`: after `to`. `patch` and `fresh` are for patch mode.
 * @entity rerun-preview-result
 */
export type PreviewAction = 'reuse' | 'run' | 'patch' | 'fresh' | 'skip';

/** @entity rerun-preview-result */
export interface PreviewNode {
  /** The node in storage form (`build/02-api/implement`). */
  readonly path: string;
  readonly kind: 'agent' | 'command' | 'stack';
  readonly action: PreviewAction;
  /** A reused node: the run that executed it. */
  readonly reusedFrom?: string;
  /** A reused node that would not resolve the same now: the rerun's warning for it. */
  readonly warning?: PreviewWarning;
  /**
   * A stack whose slice list is made again by a step that runs again: its slices (and their
   * nodes) are unknown until that step has run, so they have no rows.
   */
  readonly slicesRegenerated?: true;
}

/** @entity rerun-preview-result */
export interface PreviewWarning {
  readonly message: string;
  /** The fingerprint components that changed; absent when the node could not be compared. */
  readonly changed?: readonly FingerprintComponent[];
}

/**
 * One extra context entry the rerun will carry. Without `addedBy` it is new in this rerun.
 * @entity rerun-preview-result
 */
export type PreviewExtraContext =
  | { readonly kind: 'text'; readonly addedBy?: string; readonly note: string }
  | { readonly kind: 'file'; readonly addedBy?: string; readonly source: string };

/** @entity rerun-preview-result */
export interface RerunPreview {
  readonly parent: string;
  readonly mode: RerunMode;
  /** The point in user form (`build:02`). */
  readonly from: string;
  readonly to?: string;
  /** The pipeline the rerun uses: the current file or the parent's snapshot. */
  readonly pipeline: { readonly name: string; readonly file: string; readonly snapshot: boolean };
  /** Every known node in run order. */
  readonly nodes: readonly PreviewNode[];
  /** Per repo: the run branch SHA and the slice branches the rerun starts from. */
  readonly restore: Readonly<Record<string, RepoRestore>>;
  /** The parent's entries (inherited) first, then the new ones. */
  readonly extraContext: readonly PreviewExtraContext[];
  /** Every warning the rerun would give, in order (the same texts as its `Warning` events). */
  readonly warnings: readonly string[];
}
