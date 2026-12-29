/**
 * @entity rerun-preview-result
 * @holds Exported type returned by planRerun: the parent, mode, point and pipeline used; one row per node in run order with its action (reuse, run, patch, fresh, skip), for reused nodes their fingerprint warning with the changed components, and for nodes that run again the extra-context entries they will receive with their relation (run-wide, own, earlier); per repo the branch tips restored and, in a patch, the commits that will be replayed; the extra context the rerun will carry, each entry with its target in user form; warnings for inherited targets that match nothing; a flag on nodes that depend on a slice list that is regenerated; and the pause target, with a mark on the row the run pauses after (on the stack's row when it names a slice of a regenerated list).
 * @invariant Producing it creates no run, no branch and no file in the runs folder.
 * @invariant Its warnings equal the ones the same request records when run, as long as nothing on disk changes in between.
 * @dependsOn refs, run, fingerprint
 */
import type { FingerprintComponent } from '../fingerprint/fingerprint.js';
import type { RepoRestore } from '../run/refs.js';
import type { RerunMode } from '../run/run.js';

/**
 * What the rerun would do with a node. `reuse`: copied from the parent; `run`: runs again;
 * `skip`: after `to`; `patch`: runs again from its parent result (replayed commits, previous
 * outputs); `fresh`: in a patch, a node the parent has no result for, run as new.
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
  /** The row the run pauses after (`pauseAfter`): the step's row, a slice's last sub-node, or the stack's row when the slice has no rows. */
  readonly pausesAfter?: true;
  /**
   * An agent node that runs again: the extra-context entries it will receive, in the order it
   * gets them. Absent when the rerun carries no extra context.
   */
  readonly extraContext?: readonly PreviewNodeContext[];
}

/**
 * One extra-context entry a node will receive, and how it relates to the node.
 * @entity rerun-preview-result
 */
export interface PreviewNodeContext {
  /** Index into the preview's `extraContext`. */
  readonly entry: number;
  /** `run-wide`: untargeted; `own`: its target contains the node; `earlier`: fixed in an earlier node. */
  readonly relation: 'run-wide' | 'own' | 'earlier';
  /** An earlier entry aimed at another slice of the node's stack ("the previous PR"). */
  readonly acrossSlices?: true;
}

/** @entity rerun-preview-result */
export interface PreviewWarning {
  readonly message: string;
  /** The fingerprint components that changed; absent when the node could not be compared. */
  readonly changed?: readonly FingerprintComponent[];
}

/**
 * One extra context entry the rerun will carry. Without `addedBy` it is new in this rerun;
 * `target` is in user form with the slice id (`build:auth-api`), absent for a run-wide entry.
 * @entity rerun-preview-result
 */
export type PreviewExtraContext =
  | { readonly kind: 'text'; readonly addedBy?: string; readonly note: string; readonly target?: string }
  | { readonly kind: 'file'; readonly addedBy?: string; readonly source: string; readonly target?: string };

/**
 * The commits of one parent node a patched node replays in one repo (SHAs, oldest first).
 * @entity rerun-preview-result
 */
export interface PreviewReplay {
  /** The node's storage path in the parent. */
  readonly path: string;
  readonly commits: readonly string[];
}

/** @entity rerun-preview-result */
export interface RerunPreview {
  readonly parent: string;
  readonly mode: RerunMode;
  /** The point in user form (`build:02`). */
  readonly from: string;
  readonly to?: string;
  /** The checked pause target in canonical user form (`build:02`), when the rerun pauses after a chosen node. */
  readonly pauseAfter?: string;
  /** The pipeline the rerun uses: the current file or the parent's snapshot. */
  readonly pipeline: { readonly name: string; readonly file: string; readonly snapshot: boolean };
  /** Every known node in run order. */
  readonly nodes: readonly PreviewNode[];
  /** Per repo: the run branch SHA and the slice branches the rerun starts from. */
  readonly restore: Readonly<Record<string, RepoRestore>>;
  /** In a patch: per repo, the parent commits the patched nodes will replay, node by node in run order. */
  readonly replay?: Readonly<Record<string, readonly PreviewReplay[]>>;
  /** The parent's entries (inherited) first, then the new ones. */
  readonly extraContext: readonly PreviewExtraContext[];
  /**
   * Every warning the rerun would give, in order (the same texts as its `Warning` events),
   * inherited extra-context targets that match nothing included.
   */
  readonly warnings: readonly string[];
}
