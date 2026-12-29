/**
 * @entity rerun-plan
 * @holds Internal. The decision for a rerun: parent run, the pipeline used (current files or the parent's snapshot), the start node, the nodes before it to reuse (the parent's state of each, by storage path), the branch tips to restore per repo, and the parent's repos; the mode and the bound extra context (the parent's entries, then this run's, each with its canonical target) and the warnings for inherited targets that match nothing; the checked pause target; and per node from the point its treatment (run, patch or fresh) and previous result (outputs, its own commit range per repo, fingerprint), keyed by step, slice id and sub-step, so a changed slice list still finds it. Fingerprint warnings are not part of it: they need the new run's resolved context, so step-runner compares fingerprints as it reuses each node.
 * @invariant The start node exists in both the parent and the pipeline used; a slice index exists in the reused slice list.
 * @invariant Every reused node succeeded in the parent (or was reused there).
 * @invariant Only the planner decides a node's treatment (r12): in a reforge every node runs; in a patch a node with a succeeded parent result is patched, any other runs fresh.
 * @dependsOn run, step-run, step-path, refs, repo-binding, extra-context, fingerprint
 */
import type { Fingerprint } from '../fingerprint/fingerprint.js';
import type { BoundExtraContext } from '../run/extra-context.js';
import type { RepoSource } from '../run/repo-binding.js';
import type { CommitRange, RestorePoint } from '../run/refs.js';
import type { RerunMode, Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import type { NodePath } from '../step-path/step-path.js';

/** @entity rerun-plan */
export type Treatment = 'run' | 'patch' | 'fresh';

/**
 * What a node produced in the parent run, so a patch can start from it.
 * @entity rerun-plan
 */
export interface PreviousResult {
  /** The parent run, where the node's files are. */
  readonly run: string;
  /** The node's storage path in the parent (its slice index may differ now). */
  readonly path: string;
  /** Absolute output paths in the parent, by name. */
  readonly outputs: Readonly<Record<string, string>>;
  /** Its own commit range per repo it committed in. */
  readonly commits: Readonly<Record<string, CommitRange>>;
  readonly fingerprint?: Fingerprint;
}

/** @entity rerun-plan */
export interface NodeTreatment {
  readonly treatment: Treatment;
  /** Set for a patched node. */
  readonly previous?: PreviousResult;
}

/**
 * The planner's treatment of every node from the point, as a lookup by step, slice id and
 * sub-step, so a slice list that changed in a patch still finds a kept slice's previous result.
 * @entity rerun-plan
 */
export class NodeTreatments {
  constructor(
    private readonly mode: RerunMode,
    private readonly previous: ReadonlyMap<string, PreviousResult> = new Map(),
    private readonly slices: ReadonlyMap<string, readonly string[]> = new Map(),
  ) {}

  /** The key of a node: `step`, `step/<slice id>` or `step/<slice id>/<sub-step>`. */
  public static key(node: Pick<NodePath, 'step' | 'subStep'> & { readonly slice?: { readonly id: string } }): string {
    return [node.step, ...node.slice !== undefined ? [node.slice.id] : [], ...node.subStep !== undefined ? [node.subStep] : []].join('/');
  }

  public of(node: Pick<NodePath, 'step' | 'subStep'> & { readonly slice?: { readonly id: string } }): NodeTreatment {
    if (this.mode !== 'patch') {
      return { treatment: 'run' };
    }
    const previous = this.previous.get(NodeTreatments.key(node));
    return previous !== undefined ? { treatment: 'patch', previous } : { treatment: 'fresh' };
  }

  /** In a patch: the slice ids the parent ran for a stack, in its order. */
  public parentSlices(stack: string): readonly string[] | undefined {
    return this.mode === 'patch' ? this.slices.get(stack) : undefined;
  }

  /** Every previous result from the point, in the parent's run order. */
  public previousResults(): readonly PreviousResult[] {
    return [...this.previous.values()];
  }
}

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
  /** Inherited extra-context targets that match nothing in this run (those entries are left out). */
  readonly warnings: readonly string[];
  /** The treatment and previous result of each node from the point. */
  readonly treatments: NodeTreatments;
  /** The pause target, checked by pause-target (canonical user form). */
  readonly pauseAfter?: string;
}
