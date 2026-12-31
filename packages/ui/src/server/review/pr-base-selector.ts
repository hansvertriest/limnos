/**
 * @mechanic pr-base-selector
 * @responsibility Choose the base commit of each PR of a run for a review base, and say which bases a run offers and which is its default.
 * @hides A Strategy with two implementations behind one port, picked by the review base: RunBase (today's choice: the run's base commit for a repo PR or a first slice, slice n−1's head for slice n) and ParentBase (reads the parent run's record and refs through engine-api; a repo PR gets the parent's run branch SHA for that repo; a slice PR the parent's slice with the same slice id, matched by id, not by index or slice key, so a reordered slice list still matches, replayed onto what this slice sits on: `merge-tree --write-tree --merge-base <what the parent's slice sat on> <what this one sits on> <the parent's slice>`, wrapped in a deterministic commit, so the PR shows only its own change against the parent's same slice; the plain slice tip when both sit on the same commit; falls back to RunBase with a reason when the parent has no such slice or repo, or the commit no longer exists, and to the parent's plain slice tip with `parent-conflict` when the replay conflicts). Also hides the default rule (patch rerun → `parent`, otherwise `run`), the labels, that a finished parent is read once per selector (a paused or running one on every call), and that the parent's tip and this PR's head are compared as two trees, not from their merge-base, because a patch rerun's replayed commits have new SHAs that the parent's history doesn't contain.
 * @interface A service injected into pr-review. forRun(run) → the run's bases: offer (offered, default, parent id and mode); choose(review base?) → the base to show (the default when none is asked) or why it can't be; resolve(PR, review base, base git) → the PR's resolved base (asked, used, SHA, label, fallback?), the branch it names and `held`, the real commit whose history says which of the head's commits are already there (the parent's slice tip under a replayed base). `base git` is a port pr-review gives it over its own git reads: commitExists(sha) and replay(from, onto, tip).
 * @dependsOn engine-api, review-base, refs, run, ui-api-contract
 * @rejected Adding a `parent` branch inside pr-review's existing base choice: pr-review already owns ids, git, attribution and three caches, and the parent matching (slice id lookup, fallbacks, default rule) is the part that will grow (e.g. comparing against any earlier run). Comparing slices against the parent's run branch: a slice PR would show every other slice's changes. Comparing a later slice with the parent's plain slice tip: the diff of the two trees holds every earlier slice's change again. Diffing from the merge-base: a patch rerun's replayed commits aren't in the parent's history, so the merge-base is the run's base and the toggle would show nothing new. Reading the parent's branch by name: a deleted branch would lose the base; the SHA the parent's refs recorded stays.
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

/**
 * A PR's base: the resolved base for the wire, the branch it names (shown as the PR's `base`), and
 * `held`, the real commit whose history says which of the head's commits are already there. It is
 * the resolved SHA itself, except for a replayed parent slice: that base is a synthetic commit, while
 * `held` is the parent's slice tip.
 */
export interface ChosenBase {
  readonly resolved: ResolvedReviewBase;
  readonly branch: string;
  readonly held: string;
}

/** What choosing a base reads of the PR's repository: a port pr-review gives it over its own git. */
export interface BaseGit {
  /** Whether a commit is still in the repository. */
  commitExists(sha: string): Promise<boolean>;
  /**
   * `tip`'s change since `from`, replayed onto `onto`: a commit (deterministic, so the same SHAs
   * give the same commit) whose tree is the three-way merge; undefined when it conflicts or fails.
   */
  replay(from: string, onto: string, tip: string): Promise<string | undefined>;
}

/** The answer to a requested base: the base to show, or why the run can't show it. */
export type BaseChoice = { readonly ok: true; readonly base: ReviewBase } | { readonly ok: false; readonly message: string };

/** One run's bases, its parent read once (see {@link PrBaseSelector.forRun}). */
export interface RunBases {
  readonly offer: ReviewBaseOffer;
  choose(asked: ReviewBase | undefined): BaseChoice;
  resolve(pr: PrPosition, base: ReviewBase, git: BaseGit): Promise<ChosenBase>;
}

/** One way of picking a PR's base commit (Strategy). */
interface BaseStrategy {
  pick(pr: PrPosition, git: BaseGit): Promise<ChosenBase>;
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
      held: base.sha,
      resolved: { asked: this.asked, used: 'run', sha: base.sha, label: `vs ${binding.base}`, ...fallback !== undefined ? { fallback } : {} },
    };
  }
}

/** The parent run as its bases need it: its refs, and per repo the commit it started from. */
interface ParentState {
  readonly refs: Refs;
  readonly baseShas: Readonly<Record<string, string>>;
}

/**
 * The parent run's result: a repo PR against the parent's run branch SHA for that repo, a slice PR
 * against the parent's slice with the same slice id, replayed onto this run's previous slice, so the
 * PR shows only its own change against the parent's same slice, never an earlier slice's again.
 * Falls back to the run base with a reason, or to the parent's plain slice tip when the replay conflicts.
 */
class ParentBase implements BaseStrategy {
  constructor(
    private readonly parent: ParentState,
    private readonly label: string,
    private readonly fallback: RunBase,
  ) {}

  public async pick(pr: PrPosition, git: BaseGit): Promise<ChosenBase> {
    const name = pr.binding.name;
    const repo = this.parent.refs[name];
    if (repo === undefined) {
      return this.fallback.of(pr, 'new-repo');
    }
    if (pr.slice === undefined) {
      return await git.commitExists(repo.sha) ? this.tip(repo.branch, repo.sha) : this.fallback.of(pr, 'parent-gone');
    }
    const id = pr.slice.id;
    const keys = Object.keys(repo.slices).sort();
    const key = keys.find(candidate => sliceIdOf(candidate) === id);
    const ref = key === undefined ? undefined : repo.slices[key];
    if (key === undefined || ref === undefined) {
      return this.fallback.of(pr, 'new-slice');
    }
    if (!await git.commitExists(ref.sha)) {
      return this.fallback.of(pr, 'parent-gone');
    }
    // What the parent's slice sat on (its previous slice, else its run's base) and what this one sits on.
    const previous = keys[keys.indexOf(key) - 1];
    const from = previous === undefined ? this.parent.baseShas[name] : repo.slices[previous]?.sha;
    const onto = this.fallback.of(pr).resolved.sha;
    if (from === undefined || from === onto) {
      return this.tip(ref.branch, ref.sha);
    }
    const replayed = await git.replay(from, onto, ref.sha);
    if (replayed === undefined) {
      return this.tip(ref.branch, ref.sha, 'parent-conflict');
    }
    return { branch: ref.branch, held: ref.sha, resolved: { asked: 'parent', used: 'parent', sha: replayed, label: this.label } };
  }

  private tip(branch: string, sha: string, fallback?: ReviewBaseFallback): ChosenBase {
    return { branch, held: sha, resolved: { asked: 'parent', used: 'parent', sha, label: this.label, ...fallback !== undefined ? { fallback } : {} } };
  }
}

/** Reads a run's parent through the engine and hands out its bases (Factory of the strategies). */
export class PrBaseSelector {
  /** Finished parents, read once: their refs no longer move. */
  private readonly finished = new Map<string, ParentState>();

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
      resolve: (pr, base, git) => {
        const runBase = new RunBase(base);
        const strategy: BaseStrategy = base === 'parent' && parent !== undefined ? new ParentBase(parent, label, runBase) : runBase;
        return strategy.pick(pr, git);
      },
    };
  }

  /** The direct parent's refs and base commits; undefined when its record or its refs can't be read. */
  private async readParent(id: string): Promise<ParentState | undefined> {
    const known = this.finished.get(id);
    if (known !== undefined) {
      return known;
    }
    try {
      const details = await this.engine.getRun(id);
      const refs = details === undefined ? undefined : await this.engine.getRefs(id);
      if (details === undefined || refs === undefined) {
        return undefined;
      }
      const baseShas = Object.fromEntries(Object.values(details.run.repos).map(binding => [binding.name, binding.baseSha]));
      const state = { refs, baseShas };
      if (details.run.status === 'succeeded' || details.run.status === 'failed') {
        this.finished.set(id, state);
      }
      return state;
    } catch {
      return undefined;
    }
  }
}

/** `02-auth-api` → `auth-api`; a key without an index is its own id. */
function sliceIdOf(key: string): string {
  return /^\d+-(.+)$/.exec(key)?.[1] ?? key;
}
