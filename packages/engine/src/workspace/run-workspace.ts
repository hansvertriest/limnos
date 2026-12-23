/**
 * @mechanic run-workspace
 * @responsibility Own a run's workspace and branch layout across all its repos: worktrees, the run branch, slice branches, commits and the commit policy.
 * @hides A service per run, using git-client. Hides the workspace folder, branch naming (the run branch `limnos/<run-id>/run` and slice branches `limnos/<run-id>/<slice-key>`, side by side because git can't nest a branch under another), which branch each repo's worktree is on (its head: the run branch, then its latest slice branch, so after a stack every repo is on the top of its stack), branching a slice off that repo's previous slice branch (or its run branch), the commit message `limnos(<step>[/<slice>]): …`, the policy checks (commit none + changes = failure; changes in a repo the slice doesn't list = failure), and restoring a rerun's branches under the new run id at recorded SHAs.
 * @interface create(run id, workspace dir, repo sources) → workspace with its repo bindings; prepare(restore point?) → refs; openSlice(slice node, slice repos) → the slice branch and the repos it applies to; sliceBranch(slice node) → a restored slice's branch; commitStep(node, policy, allowed repos?) → commits per repo or a policy failure; tips() → refs. Refs are recorded through an injected callback before their events are published.
 * @dependsOn git-client, repo-binding, refs, event-bus, step-path-codec, step-path
 * @rejected Git calls in the runners: branch naming and the per-repo stacking rule would live in three places and drift between run and rerun.
 * @invariant Never touches a repo's source checkout or its current branch.
 */
import { join } from 'node:path';
import type { EventPublisher } from '../events/event-bus.js';
import type { GitClientFactory } from '../git/git-client.js';
import type { RepoBinding, RepoSource } from '../run/repo-binding.js';
import type { BranchRef, Refs, RepoRefs } from '../run/refs.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { NodePath, SlicePosition } from '../step-path/step-path.js';

/** Persists refs (run-store's `refs.json`); called before the matching events are published (r8). */
export type RefsRecorder = (refs: Refs) => Promise<void>;

export type CommitPolicy = 'auto' | 'none';

export type CommitOutcome =
  | { readonly ok: true; readonly commits: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly error: string };

/** A slice's branch: the same name in every repo it applies to. */
export interface SliceBranch {
  readonly branch: string;
  /** The repos the slice applies to, in binding order. */
  readonly repos: readonly string[];
}

/** The branch a repo's worktree is on; `slice` is set when it is a slice branch. */
interface Head {
  readonly branch: string;
  readonly slice?: string;
}

/**
 * Where each repo stood at a rerun's point: its run branch SHA and, in stack order, the slice
 * branches before the point. The worktree ends on the last one (or the run branch).
 */
export type RestorePoint = Readonly<Record<string, RepoRestore>>;

export interface RepoRestore {
  readonly sha: string;
  readonly slices: readonly RestoredSlice[];
}

export interface RestoredSlice {
  /** The slice key, e.g. `02-auth-api`. */
  readonly key: string;
  /** The slice node in storage form, e.g. `build/02-auth-api`. */
  readonly path: string;
  readonly sha: string;
}

export interface WorkspaceRequest {
  readonly runId: string;
  readonly workspaceDir: string;
  readonly repos: readonly RepoSource[];
  readonly recordRefs: RefsRecorder;
}

/** Builds the workspace of one run (Factory), so the runner never forms branch names itself. */
export class RunWorkspaceFactory {
  constructor(
    private readonly git: GitClientFactory,
    private readonly events: EventPublisher,
  ) {}

  public create(request: WorkspaceRequest): RunWorkspace {
    return new RunWorkspace(request, this.git, this.events);
  }
}

export class RunWorkspace {
  public readonly bindings: readonly RepoBinding[];
  private readonly refs = new Map<string, RepoRefs>();
  private readonly heads = new Map<string, Head>();

  constructor(
    private readonly request: WorkspaceRequest,
    private readonly git: GitClientFactory,
    private readonly events: EventPublisher,
  ) {
    const branch = `limnos/${request.runId}/run`;
    this.bindings = request.repos.map(repo => ({ ...repo, worktree: join(request.workspaceDir, repo.name), branch }));
  }

  public get path(): string {
    return this.request.workspaceDir;
  }

  /**
   * Creates a worktree per repo at `workspace/<repo>/`, on the run branch made from the repo's base
   * commit. With a restore point (a rerun) the run branch starts at the recorded SHA instead, the
   * slice branches before the point are recreated under this run's id at their recorded SHAs, and
   * each worktree is checked out on the top of its restored stack.
   */
  public async prepare(restore?: RestorePoint): Promise<Refs> {
    const created: { repo: string; branch: string; sha: string; path?: string }[] = [];
    for (const binding of this.bindings) {
      const point = restore === undefined ? { sha: binding.baseSha, slices: [] } : restore[binding.name];
      if (point === undefined) {
        throw new Error(`no restore point for repo \`${binding.name}\``);
      }
      await this.git(binding.path).addWorktree(binding.worktree, binding.branch, point.sha);
      this.refs.set(binding.name, { branch: binding.branch, sha: point.sha, slices: {} });
      this.heads.set(binding.name, { branch: binding.branch });
      created.push({ repo: binding.name, branch: binding.branch, sha: point.sha });
      const git = this.git(binding.worktree);
      for (const slice of point.slices) {
        const branch = this.sliceBranchName(slice.key);
        await git.createBranch(branch, slice.sha);
        this.setRef(binding.name, slice.key, { branch, sha: slice.sha });
        this.heads.set(binding.name, { branch, slice: slice.key });
        created.push({ repo: binding.name, branch, sha: slice.sha, path: slice.path });
      }
      const head = this.heads.get(binding.name);
      if (head?.slice !== undefined) {
        await git.checkout(head.branch);
      }
    }
    await this.request.recordRefs(this.tips());
    for (const { repo, branch, sha, path } of created) {
      this.events.publish({ runId: this.request.runId, type: 'BranchCreated', repo, branch, sha, ...path !== undefined ? { path } : {} });
    }
    return this.tips();
  }

  /** The branch of a slice that already exists (a restored one), and the repos that have it. */
  public sliceBranch(slice: NodePath & { readonly slice: SlicePosition }): SliceBranch {
    const key = stepPathCodec.sliceKey(slice.slice);
    return { branch: this.sliceBranchName(key), repos: this.bindings.filter(b => this.refs.get(b.name)?.slices[key] !== undefined).map(b => b.name) };
  }

  /**
   * Opens a slice's branch `limnos/<run-id>/<slice-key>` in every repo the slice lists (all repos
   * when it lists none). In each repo it starts at that repo's head, which is its previous slice
   * branch or, before the first slice there, its run branch; the worktree is checked out on it.
   * Repos the slice doesn't list stay where they are.
   */
  public async openSlice(slice: NodePath & { readonly slice: SlicePosition }, sliceRepos: readonly string[] | undefined): Promise<SliceBranch> {
    const key = stepPathCodec.sliceKey(slice.slice);
    const branch = this.sliceBranchName(key);
    const applies = this.bindings.filter(binding => sliceRepos === undefined || sliceRepos.includes(binding.name));
    const created: { repo: string; sha: string }[] = [];
    for (const binding of applies) {
      const sha = this.headSha(binding.name);
      const git = this.git(binding.worktree);
      await git.createBranch(branch, sha);
      await git.checkout(branch);
      this.heads.set(binding.name, { branch, slice: key });
      this.setRef(binding.name, key, { branch, sha });
      created.push({ repo: binding.name, sha });
    }
    await this.request.recordRefs(this.tips());
    const path = stepPathCodec.format({ step: slice.step, slice: slice.slice }, 'storage');
    for (const { repo, sha } of created) {
      this.events.publish({ runId: this.request.runId, type: 'BranchCreated', repo, branch, sha, path });
    }
    return { branch, repos: applies.map(binding => binding.name) };
  }

  /**
   * Applies a node's commit policy in every repo: `auto` commits each repo with changes on the
   * branch it is on, `none` fails if any repo has changes. With `allowed` (a slice's repos), changes
   * in any other repo fail the node.
   */
  public async commitStep(node: NodePath, policy: CommitPolicy, allowed?: readonly string[]): Promise<CommitOutcome> {
    const changed: { binding: RepoBinding; files: string[] }[] = [];
    for (const binding of this.bindings) {
      const files = await this.git(binding.worktree).changedFiles();
      if (files.length > 0) {
        changed.push({ binding, files });
      }
    }
    if (policy === 'none' && changed.length > 0) {
      return { ok: false, error: `the step has \`git.commit: none\` but changed files in ${describe(changed)}` };
    }
    const outside = allowed === undefined ? [] : changed.filter(({ binding }) => !allowed.includes(binding.name));
    if (outside.length > 0) {
      const slice = node.slice !== undefined ? `slice ${stepPathCodec.sliceKey(node.slice)}` : 'the slice';
      return { ok: false, error: `changed files in ${describe(outside)}, a repo ${slice} doesn't list (it lists ${allowed?.join(', ') ?? ''})` };
    }
    if (changed.length === 0) {
      return { ok: true, commits: {} };
    }
    const message = this.commitMessage(node);
    const commits: { repo: string; branch: string; sha: string }[] = [];
    for (const { binding } of changed) {
      const sha = await this.git(binding.worktree).commitAll(message);
      const head = this.heads.get(binding.name) ?? { branch: binding.branch };
      this.setRef(binding.name, head.slice, { branch: head.branch, sha });
      commits.push({ repo: binding.name, branch: head.branch, sha });
    }
    await this.request.recordRefs(this.tips());
    const path = stepPathCodec.format(node, 'storage');
    for (const { repo, branch, sha } of commits) {
      this.events.publish({ runId: this.request.runId, type: 'Committed', repo, branch, sha, message, path });
    }
    return { ok: true, commits: Object.fromEntries(commits.map(({ repo, sha }) => [repo, sha])) };
  }

  /** The current branch state of every repo. */
  public tips(): Refs {
    return Object.fromEntries(this.refs);
  }

  private sliceBranchName(key: string): string {
    return `limnos/${this.request.runId}/${key}`;
  }

  /** The SHA a repo's head branch points at. */
  private headSha(repo: string): string {
    const refs = this.refs.get(repo);
    const head = this.heads.get(repo);
    const sha = head?.slice !== undefined ? refs?.slices[head.slice]?.sha : refs?.sha;
    if (sha === undefined) {
      throw new Error(`repo \`${repo}\` has no recorded head; was the workspace prepared?`);
    }
    return sha;
  }

  /** Records a branch's SHA: the run branch, or the slice branch with that key. */
  private setRef(repo: string, slice: string | undefined, ref: BranchRef): void {
    const current = this.refs.get(repo);
    if (current === undefined) {
      return;
    }
    this.refs.set(repo, slice === undefined ? { ...current, sha: ref.sha } : { ...current, slices: { ...current.slices, [slice]: ref } });
  }

  /** `limnos(<step>[/<slice-key>]): …` plus the run id in the body. */
  private commitMessage(node: NodePath): string {
    const scope = node.slice !== undefined ? `${node.step}/${stepPathCodec.sliceKey(node.slice)}` : node.step;
    const subject = node.subStep !== undefined ? `changes from ${node.subStep}` : `changes from step ${node.step}`;
    return `limnos(${scope}): ${subject}\n\nLimnos run ${this.request.runId}`;
  }
}

/** `a (x.txt, y.txt); b (z.txt)`: the repos and the first few files each. */
function describe(changed: readonly { readonly binding: RepoBinding; readonly files: readonly string[] }[]): string {
  return changed.map(({ binding, files }) => `${binding.name} (${files.slice(0, 5).join(', ')}${files.length > 5 ? ', …' : ''})`).join('; ');
}
