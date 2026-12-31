/**
 * @mechanic pr-base-selector
 * @responsibility Choose the base commit of each PR of a run for a review base, and say which bases a run offers and which is its default.
 * @hides A Strategy with two implementations behind one port, picked by the review base: RunBase (today's choice: the run's base commit for a repo PR or a first slice, slice n−1's head for slice n) and ParentBase (reads the parent run's record and refs through engine-api; a repo PR gets the parent's run branch SHA for that repo, a slice PR the parent's slice SHA with the same slice id, matched by id, not by index or slice key, so a reordered slice list still matches; falls back to RunBase with a reason when the parent has no such slice or repo, or the commit no longer exists). Also hides the default rule (patch rerun → `parent`, otherwise `run`), the labels, and that the parent's tip and this PR's head are compared as two trees, not from their merge-base, because a patch rerun's replayed commits have new SHAs that the parent's history doesn't contain.
 * @interface A service injected into pr-review. forRun(run) → the run's bases, read once: offer (offered, default, parent id and mode); choose(review base?) → the base to show (the default when none is asked) or why it can't be; resolve(PR, review base, commitExists) → the PR's resolved base (asked, used, SHA, label, fallback?) and the branch it names. `commitExists` is a port pr-review gives it over its own git reads.
 * @dependsOn engine-api, review-base, refs, run, ui-api-contract
 * @rejected Adding a `parent` branch inside pr-review's existing base choice: pr-review already owns ids, git, attribution and three caches, and the parent matching (slice id lookup, fallbacks, default rule) is the part that will grow (e.g. comparing against any earlier run). Comparing slices against the parent's run branch: a slice PR would show every other slice's changes. Diffing from the merge-base: a patch rerun's replayed commits aren't in the parent's history, so the merge-base is the run's base and the toggle would show nothing new.
 * @rejected Reading the parent's branch by name: a deleted branch would lose the base; the SHA the parent's refs recorded stays.
 */
import type { Engine, RepoBinding, RepoRefs, Refs, Run } from '@limnos/engine';
import type { ResolvedReviewBase, ReviewBase, ReviewBaseFallback, ReviewBaseOffer } from '../../contract/ui-api-contract.js';

/** Where a PR sits in its run, as far as choosing its base cares. */
export interface PrPosition {
  readonly binding: RepoBinding;
  /** The run's refs of this repo; undefined before the run has any. */
  readonly refs: RepoRefs | undefined;
  /** The slice whose branch is the head, by its key (`02-auth-api`) and id (`auth-api`). */
  readonly slice?: { readonly key: string; readonly id: string };
}

/** A PR's base: the resolved base for the wire, and the branch it names (shown as the PR's `base`). */
export interface ChosenBase {
  readonly resolved: ResolvedReviewBase;
  readonly branch: string;
}

/** Whether a commit is still in the PR's repository. */
export type CommitExists = (sha: string) => Promise<boolean>;

/** The answer to a requested base: the base to show, or why the run can't show it. */
export type BaseChoice = { readonly ok: true; readonly base: ReviewBase } | { readonly ok: false; readonly message: string };

/** One run's bases, its parent read once (see {@link PrBaseSelector.forRun}). */
export interface RunBases {
  readonly offer: ReviewBaseOffer;
  choose(asked: ReviewBase | undefined): BaseChoice;
  resolve(pr: PrPosition, base: ReviewBase, commitExists: CommitExists): Promise<ChosenBase>;
}

/** One way of picking a PR's base commit (Strategy). */
interface BaseStrategy {
  pick(pr: PrPosition, commitExists: CommitExists): Promise<ChosenBase>;
}

/** Today's base: the run's base commit for a repo PR or the first slice, slice n−1's head for slice n. */
class RunBase implements BaseStrategy {
  constructor(private readonly asked: ReviewBase) {}

  public pick(pr: PrPosition): Promise<ChosenBase> {
    return Promise.resolve(this.of(pr));
  }

  /** The run base, as asked (`run`) or as the fallback of `parent` with its reason. */
  public of(pr: PrPosition, fallback?: ReviewBaseFallback): ChosenBase {
    const { binding, refs, slice } = pr;
    let base = { branch: binding.base, sha: binding.baseSha };
    if (slice !== undefined && refs !== undefined) {
      const keys = Object.keys(refs.slices).sort();
      const previous = keys[keys.indexOf(slice.key) - 1];
      const ref = previous === undefined ? undefined : refs.slices[previous];
      if (ref !== undefined) {
        base = { branch: ref.branch, sha: ref.sha };
      }
    }
    return {
      branch: base.branch,
      resolved: { asked: this.asked, used: 'run', sha: base.sha, label: `vs ${binding.base}`, ...fallback !== undefined ? { fallback } : {} },
    };
  }
}

/**
 * The parent run's result: a repo PR against the parent's run branch SHA for that repo, a slice PR
 * against the parent's slice with the same slice id. Falls back to the run base with a reason.
 */
class ParentBase implements BaseStrategy {
  constructor(
    private readonly parentRefs: Refs,
    private readonly label: string,
    private readonly fallback: RunBase,
  ) {}

  public async pick(pr: PrPosition, commitExists: CommitExists): Promise<ChosenBase> {
    const repo = this.parentRefs[pr.binding.name];
    if (repo === undefined) {
      return this.fallback.of(pr, 'new-repo');
    }
    let tip = { branch: repo.branch, sha: repo.sha };
    if (pr.slice !== undefined) {
      const id = pr.slice.id;
      const key = Object.keys(repo.slices).find(candidate => sliceIdOf(candidate) === id);
      const ref = key === undefined ? undefined : repo.slices[key];
      if (ref === undefined) {
        return this.fallback.of(pr, 'new-slice');
      }
      tip = { branch: ref.branch, sha: ref.sha };
    }
    if (!await commitExists(tip.sha)) {
      return this.fallback.of(pr, 'parent-gone');
    }
    return { branch: tip.branch, resolved: { asked: 'parent', used: 'parent', sha: tip.sha, label: this.label } };
  }
}

/** Reads a run's parent through the engine and hands out its bases (Factory of the strategies). */
export class PrBaseSelector {
  constructor(private readonly engine: Pick<Engine, 'getRun' | 'getRefs'>) {}

  public async forRun(run: Run): Promise<RunBases> {
    const parent = run.parent === undefined ? undefined : await this.readParent(run.parent);
    const mode = run.mode ?? 'reforge';
    const offered = parent !== undefined;
    const offer: ReviewBaseOffer = {
      offered,
      default: offered && mode === 'patch' ? 'parent' : 'run',
      ...run.parent !== undefined ? { parent: { id: run.parent, mode } } : {},
    };
    const label = mode === 'patch' ? 'vs patch branch' : 'vs parent run';
    return {
      offer,
      choose: asked => {
        const base = asked ?? offer.default;
        if (base === 'parent' && !offered) {
          return { ok: false, message: run.parent === undefined ? `run ${run.id} has no parent run to compare with` : `the parent run ${run.parent} of run ${run.id} can't be read` };
        }
        return { ok: true, base };
      },
      resolve: (pr, base, commitExists) => {
        const runBase = new RunBase(base);
        const strategy: BaseStrategy = base === 'parent' && parent !== undefined ? new ParentBase(parent, label, runBase) : runBase;
        return strategy.pick(pr, commitExists);
      },
    };
  }

  /** The direct parent's refs; undefined when its record or its refs can't be read. */
  private async readParent(id: string): Promise<Refs | undefined> {
    try {
      if (await this.engine.getRun(id) === undefined) {
        return undefined;
      }
      return await this.engine.getRefs(id);
    } catch {
      return undefined;
    }
  }
}

/** `02-auth-api` → `auth-api`; a key without an index is its own id. */
function sliceIdOf(key: string): string {
  return /^\d+-(.+)$/.exec(key)?.[1] ?? key;
}
