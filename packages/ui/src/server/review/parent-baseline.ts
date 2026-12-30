/**
 * @mechanic parent-baseline
 * @responsibility Decide, for a rerun's review compared with its parent, each PR's base in the parent run and its relation to the parent: matched, new in this run, or a parent slice dropped in this run.
 * @hides A pure planner (no git, no I/O): matching a child PR to the parent's branch (a slice PR by the slice id in its slice key, never by position or PR index; a repo PR without slices by repo, against the parent's run-branch SHA, also when the parent had slices), taking the parent's head SHA from the parent's refs, a child slice with no parent slice of its id keeping today's base and marked new, the parent slices no child PR matches listed as dropped (repo, slice id, the parent's PR index), and checking the shared-base invariant per repo (the child's binding baseSha equals the parent's) so a mismatch becomes a warning on every PR of that repo instead of an error.
 * @interface plan(child run + refs, child PRs (repo, slice key, today's base), parent run + refs) → parent baseline: per child PR id { base SHA, relation matched | new, parent ref (run id, branch, SHA) when matched, baseMismatch? }, and dropped parent slices.
 * @dependsOn run, refs, repo-binding, step-path-codec, parent-comparison
 * @rejected Inlining the parent lookup in pr-review's builder: its base choice for the whole feature is already subtle (first PR's stable key, slice order), and mixing slice-id matching, dropped detection and the base check into it makes neither testable without git. Matching slices by position or PR index: a reforge that regenerates the slice list shifts every index, so PR 2 would be diffed against an unrelated parent slice.
 * @invariant A rerun's bindings carry the parent's baseSha (the engine passes the parent's baseSha as `bases` and the planner restores the parent's tips), so a matched PR's diff is a straight branch-to-branch diff over a shared base. The planner checks this and never relies on it: a mismatch is a warning on the PR, and the diff is still shown.
 */
import { stepPathCodec } from '@limnos/engine';
import type { Refs, Run } from '@limnos/engine';

/** One PR of the child run, as pr-review resolved it for the whole feature. */
export interface ChildPr {
  readonly id: string;
  readonly repo: string;
  /** The slice key of its head (`02-auth-api`), absent for a repo without slices. */
  readonly sliceKey?: string;
  /** Today's base: the previous slice's head, else the run's base. */
  readonly baseBranch: string;
  readonly baseSha: string;
}

/** Where one child PR is diffed from in parent mode. */
export interface PrBaseline {
  readonly relation: 'matched' | 'new';
  readonly baseBranch: string;
  readonly baseSha: string;
  /** The parent's branch it is matched with; absent for `new`. */
  readonly parentRef?: { readonly runId: string; readonly branch: string; readonly sha: string };
  readonly baseMismatch?: { readonly childBaseSha: string; readonly parentBaseSha: string };
}

/** A parent slice no child PR matches. */
export interface DroppedParentSlice {
  readonly repo: string;
  readonly sliceKey: string;
  readonly sliceId: string;
  readonly index: number;
  /** The parent's PR id of it, `<repo>:<n>`. */
  readonly parentPr: string;
}

export interface ParentBaselinePlan {
  readonly parentRunId: string;
  readonly prs: ReadonlyMap<string, PrBaseline>;
  readonly dropped: readonly DroppedParentSlice[];
}

/** One side of the comparison: a run and its branch state. */
export interface RunSide {
  readonly run: Run;
  readonly refs: Refs | undefined;
}

/** Plans each child PR's parent baseline (pure: everything it needs is passed in). */
export class ParentBaseline {
  public plan(child: RunSide, prs: readonly ChildPr[], parent: RunSide): ParentBaselinePlan {
    const parentRunId = parent.run.id;
    const planned = new Map<string, PrBaseline>();
    const matchedKeys = new Map<string, Set<string>>();
    for (const pr of prs) {
      const mismatch = this.mismatch(child.run, parent.run, pr.repo);
      const extra = mismatch !== undefined ? { baseMismatch: mismatch } : {};
      const head = this.parentHead(parent, pr);
      if (head === undefined) {
        planned.set(pr.id, { relation: 'new', baseBranch: pr.baseBranch, baseSha: pr.baseSha, ...extra });
        continue;
      }
      if (head.sliceKey !== undefined) {
        matchedKeys.set(pr.repo, (matchedKeys.get(pr.repo) ?? new Set()).add(head.sliceKey));
      }
      planned.set(pr.id, {
        relation: 'matched',
        baseBranch: head.branch,
        baseSha: head.sha,
        parentRef: { runId: parentRunId, branch: head.branch, sha: head.sha },
        ...extra,
      });
    }
    return { parentRunId, prs: planned, dropped: this.dropped(child.run, prs, parent, matchedKeys) };
  }

  /** The parent's head a child PR is matched with: its slice by slice id, else the repo's run branch. */
  private parentHead(parent: RunSide, pr: ChildPr): { branch: string; sha: string; sliceKey?: string } | undefined {
    const binding = parent.run.repos[pr.repo];
    if (binding === undefined) {
      return undefined;
    }
    const refs = parent.refs?.[pr.repo];
    if (pr.sliceKey === undefined) {
      return refs !== undefined ? { branch: refs.branch, sha: refs.sha } : { branch: binding.base, sha: binding.baseSha };
    }
    const id = sliceOf(pr.sliceKey)?.id;
    for (const [key, ref] of Object.entries(refs?.slices ?? {})) {
      if (id !== undefined && sliceOf(key)?.id === id) {
        return { branch: ref.branch, sha: ref.sha, sliceKey: key };
      }
    }
    return undefined;
  }

  /**
   * The parent slices no child PR matched, in repos where the child has slices. While the child
   * still runs its later slices may not exist yet, so nothing is listed as dropped then.
   */
  private dropped(child: Run, prs: readonly ChildPr[], parent: RunSide, matched: ReadonlyMap<string, ReadonlySet<string>>): DroppedParentSlice[] {
    if (child.status === 'running' || child.status === 'paused') {
      return [];
    }
    const dropped: DroppedParentSlice[] = [];
    for (const repo of Object.keys(child.repos)) {
      if (!prs.some(pr => pr.repo === repo && pr.sliceKey !== undefined)) {
        continue;
      }
      for (const key of Object.keys(parent.refs?.[repo]?.slices ?? {}).sort()) {
        const slice = sliceOf(key);
        if (slice !== undefined && matched.get(repo)?.has(key) !== true) {
          dropped.push({ repo, sliceKey: key, sliceId: slice.id, index: slice.index, parentPr: `${repo}:${slice.index}` });
        }
      }
    }
    return dropped;
  }

  /** r1: the shared-base invariant, checked per repo; a mismatch is a warning, never an error. */
  private mismatch(child: Run, parent: Run, repo: string): { childBaseSha: string; parentBaseSha: string } | undefined {
    const ours = child.repos[repo]?.baseSha;
    const theirs = parent.repos[repo]?.baseSha;
    return ours !== undefined && theirs !== undefined && ours !== theirs ? { childBaseSha: ours, parentBaseSha: theirs } : undefined;
  }
}

/** A slice key's index and id (`02-auth-api` → 2, `auth-api`), through the step-path codec. */
function sliceOf(key: string): { index: number; id: string } | undefined {
  const parsed = stepPathCodec.parseStorage(`stack/${key}`);
  return parsed.ok && parsed.value.slice !== undefined ? { index: parsed.value.slice.index, id: parsed.value.slice.id } : undefined;
}
