/**
 * @mechanic run-workspace
 * @responsibility Own a run's workspace and branch layout across all its repos: worktrees, the run branch, slice branches, commits and the commit policy.
 * @hides A service per run, using git-client. Hides the workspace folder, branch naming (the run branch `limnos/<run-id>/run` and slice branches `limnos/<run-id>/<slice-key>`, side by side because git can't nest a branch under another), which branch each repo's worktree is on (its head: the run branch, then its latest slice branch, so after a stack every repo is on the top of its stack), branching a slice off that repo's previous slice branch (or its run branch), the commit message `limnos(<step>[/<slice>]): …`, the policy checks (commit none + changes = failure; changes in a repo the slice doesn't list = failure), and restoring a rerun's branches under the new run id at recorded SHAs. Replaying a node's own commit range from the parent onto the current head per repo (a fast-forward when the head is still the parent's base, else cherry-picks keeping the original messages). On a conflict in a repo it switches that repo to one squashed, uncommitted three-way apply of the whole range, so there is a single conflict to resolve and no commit of the range is lost; the conflict stays in the worktree and is reported per repo (conflicted files, replayed commits). It owns the in-progress replay: commitStep concludes it as the node's commit (the replayed range plus the node's own work, its message naming the replayed commits) and refuses while any path is unresolved or holds conflict markers; abortReplay restores the head for a node that can't resolve it; and a detached scratch mode (no branches) for dry runs.
 * @interface create(run id, workspace dir, repo sources) → workspace with its repo bindings; prepare(restore point?) → refs; openSlice(slice node, slice repos) → the slice branch and the repos it applies to; sliceBranch(slice node) → a restored slice's branch; replay(node, commit range per repo) → new tips per repo plus a replay conflict per conflicted repo (files, commits), left in the worktree; abortReplay(node) → heads restored; commitStep(node, policy, allowed repos?) → commits per repo (concluding a pending replay) or a policy failure (including unresolved conflicts); tips() → refs. A scratch factory's dispose() removes its workspaces' worktrees. Refs are recorded through an injected callback before their events are published.
 * @dependsOn git-client, repo-binding, refs, event-bus, step-path-codec, step-path
 * @rejected Git calls in the runners: branch naming and the per-repo stacking rule would live in three places and drift between run and rerun.
 * @invariant Never touches a repo's source checkout or its current branch.
 */
import { join } from 'node:path';
import type { EventPublisher } from '../events/event-bus.js';
import type { GitClientFactory } from '../git/git-client.js';
import type { RepoBinding, RepoSource } from '../run/repo-binding.js';
import type { BranchRef, CommitRange, Refs, RepoRefs, RestorePoint } from '../run/refs.js';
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

/**
 * A replay that conflicted in one repo: the range was switched to one squashed, uncommitted
 * three-way apply, and these files still hold the conflict.
 */
export interface ReplayConflict {
  readonly repo: string;
  readonly files: readonly string[];
  /** The parent's commits of the range, oldest first. */
  readonly commits: readonly string[];
}

/** What a replay did: the commits replayed per repo, and a conflict per repo left for the agent. */
export interface ReplayOutcome {
  readonly replayed: Readonly<Record<string, readonly string[]>>;
  readonly conflicts: readonly ReplayConflict[];
}

/** A node's replay until its commit concludes it (or it is aborted). */
interface PendingReplay {
  readonly path: string;
  /** Each replayed repo's head SHA before the replay. */
  readonly before: ReadonlyMap<string, string>;
  readonly replayed: Readonly<Record<string, readonly string[]>>;
  /** Repos left with an uncommitted squashed apply, with the files that conflicted (maybe none). */
  readonly squashed: ReadonlyMap<string, readonly string[]>;
  /** Per squashed repo with conflicts, each conflicted file's worktree state as the conflict left it. */
  readonly leftAt: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** The branch a repo's worktree is on; `slice` is set when it is a slice branch. */
interface Head {
  readonly branch: string;
  readonly slice?: string;
}

export interface WorkspaceRequest {
  readonly runId: string;
  readonly workspaceDir: string;
  readonly repos: readonly RepoSource[];
  readonly recordRefs: RefsRecorder;
}

/**
 * Builds the workspace of one run (Factory), so the runner never forms branch names itself. A
 * scratch factory builds scratch workspaces (detached worktrees, no branches) for dry runs and
 * removes all of them on `dispose`.
 */
export class RunWorkspaceFactory {
  private readonly made: RunWorkspace[] = [];

  constructor(
    private readonly git: GitClientFactory,
    private readonly events: EventPublisher,
    private readonly mode: WorkspaceMode = 'real',
  ) {}

  public create(request: WorkspaceRequest): RunWorkspace {
    const workspace = new RunWorkspace(request, this.git, this.events, this.mode);
    if (this.mode === 'scratch') {
      this.made.push(workspace);
    }
    return workspace;
  }

  /** A scratch factory: removes the worktrees of every workspace it made. Best effort, never throws. */
  public async dispose(): Promise<void> {
    for (const workspace of this.made.splice(0)) {
      await workspace.removeScratch();
    }
  }
}

/** `scratch`: a dry run's workspace, with detached worktrees and no branches in the user's repos. */
export type WorkspaceMode = 'real' | 'scratch';

export class RunWorkspace {
  public readonly bindings: readonly RepoBinding[];
  private readonly refs = new Map<string, RepoRefs>();
  private readonly heads = new Map<string, Head>();
  private pending: PendingReplay | undefined;

  constructor(
    private readonly request: WorkspaceRequest,
    private readonly git: GitClientFactory,
    private readonly events: EventPublisher,
    private readonly mode: WorkspaceMode = 'real',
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
   *
   * In scratch mode no branch is made: each worktree is detached at the top of its restored stack,
   * the refs are only recorded (under this run's names), and no BranchCreated event is published.
   */
  public async prepare(restore?: RestorePoint): Promise<Refs> {
    if (this.mode === 'scratch') {
      return this.prepareScratch(restore);
    }
    const created: { repo: string; branch: string; sha: string; path?: string }[] = [];
    const worktrees: RepoBinding[] = [];
    try {
      for (const binding of this.bindings) {
        const point = restore === undefined ? { sha: binding.baseSha, slices: [] } : restore[binding.name];
        if (point === undefined) {
          throw new Error(`no restore point for repo \`${binding.name}\``);
        }
        await this.git(binding.path).addWorktree(binding.worktree, binding.branch, point.sha);
        worktrees.push(binding);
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
    } catch (error) {
      await this.rollBackPrepare(worktrees);
      throw error;
    }
    await this.request.recordRefs(this.tips());
    for (const { repo, branch, sha, path } of created) {
      this.events.publish({ runId: this.request.runId, type: 'BranchCreated', repo, branch, sha, ...path !== undefined ? { path } : {} });
    }
    return this.tips();
  }

  /**
   * Takes up a paused run's workspace as it was left: the worktrees and branches exist, and
   * `refs.json` says where each branch is. Each repo's head is its last slice branch (slice keys
   * sort in stack order) or its run branch; the worktree is checked out on it, in case it moved.
   */
  public async resume(refs: Refs): Promise<void> {
    this.refuseInScratch('resume');
    for (const binding of this.bindings) {
      const repo = refs[binding.name];
      if (repo === undefined) {
        throw new Error(`no recorded branches for repo \`${binding.name}\``);
      }
      this.refs.set(binding.name, repo);
      const last = Object.keys(repo.slices).sort().at(-1);
      const head = last !== undefined ? { branch: repo.slices[last]?.branch ?? this.sliceBranchName(last), slice: last } : { branch: binding.branch };
      this.heads.set(binding.name, head);
      const git = this.git(binding.worktree);
      if (await git.currentBranch() !== head.branch) {
        await git.checkout(head.branch);
      }
    }
  }

  private async prepareScratch(restore?: RestorePoint): Promise<Refs> {
    const worktrees: RepoBinding[] = [];
    try {
      for (const binding of this.bindings) {
        const point = restore === undefined ? { sha: binding.baseSha, slices: [] } : restore[binding.name];
        if (point === undefined) {
          throw new Error(`no restore point for repo \`${binding.name}\``);
        }
        const top = point.slices.at(-1)?.sha ?? point.sha;
        await this.git(binding.path).addWorktree(binding.worktree, undefined, top);
        worktrees.push(binding);
        this.refs.set(binding.name, { branch: binding.branch, sha: point.sha, slices: {} });
        this.heads.set(binding.name, { branch: binding.branch });
        for (const slice of point.slices) {
          const branch = this.sliceBranchName(slice.key);
          this.setRef(binding.name, slice.key, { branch, sha: slice.sha });
          this.heads.set(binding.name, { branch, slice: slice.key });
        }
      }
    } catch (error) {
      await this.removeScratch();
      throw error;
    }
    await this.request.recordRefs(this.tips());
    return this.tips();
  }

  /**
   * Removes a scratch workspace's worktrees from the user's repos (they have no branches). Best
   * effort: a failing removal is pruned instead, and nothing throws.
   */
  public async removeScratch(): Promise<void> {
    if (this.mode !== 'scratch') {
      throw new Error('only a scratch workspace can be removed');
    }
    for (const binding of this.bindings) {
      const source = this.git(binding.path);
      await source.removeWorktree(binding.worktree).catch(() => undefined);
      await source.pruneWorktrees().catch(() => undefined);
    }
    this.refs.clear();
    this.heads.clear();
  }

  /** A scratch workspace only walks reused nodes: anything that would change a repo is refused. */
  private refuseInScratch(what: string): void {
    if (this.mode === 'scratch') {
      throw new Error(`a scratch workspace can't ${what}`);
    }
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
    this.refuseInScratch('open a slice branch');
    const key = stepPathCodec.sliceKey(slice.slice);
    const branch = this.sliceBranchName(key);
    const applies = this.bindings.filter(binding => sliceRepos === undefined || sliceRepos.includes(binding.name));
    const created: { repo: string; sha: string }[] = [];
    const before = new Map(this.heads);
    try {
      for (const binding of applies) {
        const sha = this.headSha(binding.name);
        const git = this.git(binding.worktree);
        await git.createBranch(branch, sha);
        created.push({ repo: binding.name, sha });
        await git.checkout(branch);
        this.heads.set(binding.name, { branch, slice: key });
        this.setRef(binding.name, key, { branch, sha });
      }
    } catch (error) {
      await this.rollBackSlice(key, branch, created.map(c => c.repo), before);
      throw error;
    }
    await this.request.recordRefs(this.tips());
    const path = stepPathCodec.format({ step: slice.step, slice: slice.slice }, 'storage');
    for (const { repo, sha } of created) {
      this.events.publish({ runId: this.request.runId, type: 'BranchCreated', repo, branch, sha, path });
    }
    return { branch, repos: applies.map(binding => binding.name) };
  }

  /**
   * Replays a node's own commits from the parent onto each repo's head: a fast-forward when the
   * head is still where the range started, otherwise a cherry-pick per commit keeping its message.
   * When a pick conflicts, that repo goes back to its head and gets the whole range as one
   * squashed, uncommitted three-way apply, with the conflict left in the worktree. Only the new
   * run's branches move; the parent's commits are never changed (r16). The node's commitStep
   * concludes the replay, or abortReplay undoes it.
   */
  public async replay(node: NodePath, ranges: Readonly<Record<string, CommitRange>>): Promise<ReplayOutcome> {
    this.refuseInScratch('replay commits');
    const path = stepPathCodec.format(node, 'storage');
    if (this.pending !== undefined) {
      throw new Error(`a replay for \`${this.pending.path}\` is still pending`);
    }
    const before = new Map<string, string>();
    const replayed: Record<string, readonly string[]> = {};
    const squashed = new Map<string, readonly string[]>();
    const leftAt = new Map<string, ReadonlyMap<string, string>>();
    const events: { repo: string; branch: string; commits: readonly string[]; tip?: string; conflicted?: readonly string[] }[] = [];
    this.pending = { path, before, replayed, squashed, leftAt };
    try {
      for (const binding of this.bindings) {
        const range = ranges[binding.name];
        if (range === undefined) {
          continue;
        }
        const git = this.git(binding.worktree);
        const head = this.heads.get(binding.name) ?? { branch: binding.branch };
        const start = this.headSha(binding.name);
        before.set(binding.name, start);
        const commits = await git.commitsBetween(range.from, range.to);
        replayed[binding.name] = commits;
        if (start === range.from) {
          await git.fastForward(range.to);
          this.setRef(binding.name, head.slice, { branch: head.branch, sha: range.to });
          events.push({ repo: binding.name, branch: head.branch, commits, tip: range.to });
          continue;
        }
        let conflict = false;
        for (const sha of commits) {
          const picked = await git.cherryPick(sha);
          if (!picked.ok) {
            await git.abortCherryPick();
            conflict = true;
            break;
          }
        }
        if (conflict) {
          await git.resetHard(start);
          const files = await git.applyRange(range.from, range.to);
          squashed.set(binding.name, files);
          if (files.length > 0) {
            leftAt.set(binding.name, await git.worktreeStates(files));
          }
          events.push({ repo: binding.name, branch: head.branch, commits, ...files.length > 0 ? { conflicted: files } : {} });
          continue;
        }
        const tip = await git.headSha();
        this.setRef(binding.name, head.slice, { branch: head.branch, sha: tip });
        events.push({ repo: binding.name, branch: head.branch, commits, tip });
      }
    } catch (error) {
      await this.abortReplay(node).catch(() => undefined);
      throw error;
    }
    await this.request.recordRefs(this.tips());
    for (const event of events) {
      this.events.publish({ runId: this.request.runId, type: 'Replayed', ...event, path });
    }
    const conflicts = [...squashed].filter(([, files]) => files.length > 0).map(([repo, files]): ReplayConflict => ({ repo, files, commits: replayed[repo] ?? [] }));
    return { replayed, conflicts };
  }

  /** Undoes a node's pending replay: every replayed repo back on its head from before it. */
  public async abortReplay(node: NodePath): Promise<void> {
    const pending = this.pending;
    if (pending === undefined || pending.path !== stepPathCodec.format(node, 'storage')) {
      return;
    }
    this.pending = undefined;
    for (const [repo, sha] of pending.before) {
      const binding = this.bindings.find(b => b.name === repo);
      if (binding === undefined) {
        continue;
      }
      await this.git(binding.worktree).resetHard(sha);
      const head = this.heads.get(repo) ?? { branch: binding.branch };
      this.setRef(repo, head.slice, { branch: head.branch, sha });
    }
    await this.request.recordRefs(this.tips());
  }

  /**
   * Applies a node's commit policy in every repo: `auto` commits each repo with changes on the
   * branch it is on, `none` fails if any repo has changes. With `allowed` (a slice's repos), changes
   * in any other repo fail the node. Commits the step made itself count as changes: they are adopted
   * (recorded and published) when the repo is still on its head branch and HEAD descends from the
   * recorded SHA; a switched branch or rewritten history fails the node.
   */
  public async commitStep(node: NodePath, policy: CommitPolicy, allowed?: readonly string[]): Promise<CommitOutcome> {
    this.refuseInScratch('commit');
    const pending = this.pending?.path === stepPathCodec.format(node, 'storage') ? this.pending : undefined;
    if (pending !== undefined) {
      const unresolved = await this.unresolved(pending);
      if (unresolved.length > 0) {
        return { ok: false, error: `the replay conflict is not resolved: ${unresolved.join('; ')}` };
      }
    }
    const changed: { binding: RepoBinding; files: string[]; adopted?: string }[] = [];
    for (const binding of this.bindings) {
      const git = this.git(binding.worktree);
      const self = await this.selfCommits(binding);
      if (!self.ok) {
        return self;
      }
      const files = await git.changedFiles();
      if (files.length > 0 || self.sha !== undefined) {
        changed.push({ binding, files, ...self.sha !== undefined ? { adopted: self.sha } : {} });
      }
    }
    // A pending squashed replay is the node's own result, committed whatever the policy.
    if (policy === 'none' && changed.some(({ binding }) => pending?.squashed.has(binding.name) !== true)) {
      return { ok: false, error: `the step has \`git.commit: none\` but changed files in ${describe(changed)}` };
    }
    const outside = allowed === undefined ? [] : changed.filter(({ binding }) => !allowed.includes(binding.name));
    if (outside.length > 0) {
      const slice = node.slice !== undefined ? `slice ${stepPathCodec.sliceKey(node.slice)}` : 'the slice';
      return { ok: false, error: `changed files in ${describe(outside)}, a repo ${slice} doesn't list (it lists ${allowed?.join(', ') ?? ''})` };
    }
    const replayedTips = this.replayedTips(pending);
    if (changed.length === 0) {
      this.pending = undefined;
      return { ok: true, commits: replayedTips };
    }
    const commits: { repo: string; branch: string; sha: string; message: string }[] = [];
    for (const { binding, files, adopted } of changed) {
      const head = this.heads.get(binding.name) ?? { branch: binding.branch };
      if (adopted !== undefined) {
        this.setRef(binding.name, head.slice, { branch: head.branch, sha: adopted });
        commits.push({ repo: binding.name, branch: head.branch, sha: adopted, message: ADOPTED_MESSAGE });
      }
      if (files.length > 0) {
        const message = this.commitMessage(node, pending?.replayed[binding.name]);
        const sha = await this.git(binding.worktree).commitAll(message);
        this.setRef(binding.name, head.slice, { branch: head.branch, sha });
        commits.push({ repo: binding.name, branch: head.branch, sha, message });
      }
    }
    await this.request.recordRefs(this.tips());
    const path = stepPathCodec.format(node, 'storage');
    for (const commit of commits) {
      this.events.publish({ runId: this.request.runId, type: 'Committed', ...commit, path });
    }
    this.pending = undefined;
    return { ok: true, commits: { ...replayedTips, ...Object.fromEntries(commits.map(({ repo, sha }) => [repo, sha])) } };
  }

  /**
   * `repo (file, file)` for every squashed repo whose conflicted files still hold conflict markers,
   * or stay unmerged and untouched since the conflict (a binary or modify/delete conflict has no
   * markers). A resolved repo's files are staged, ready for the commit.
   */
  private async unresolved(pending: PendingReplay): Promise<string[]> {
    const left: string[] = [];
    for (const [repo, files] of pending.squashed) {
      const binding = this.bindings.find(b => b.name === repo);
      if (binding === undefined) {
        continue;
      }
      // The agent need not `git add` a file it edited; one it left as the conflict did stays unresolved.
      const git = this.git(binding.worktree);
      const paths = await git.unresolvedPaths(files, pending.leftAt.get(repo));
      if (paths.length > 0) {
        left.push(`${repo} (${paths.join(', ')})`);
        continue;
      }
      await git.stage(files);
    }
    return left;
  }

  /** The tips of the repos a replay already committed (fast-forwards and picks): the node's commits there. */
  private replayedTips(pending: PendingReplay | undefined): Record<string, string> {
    if (pending === undefined) {
      return {};
    }
    const tips: Record<string, string> = {};
    for (const repo of Object.keys(pending.replayed)) {
      if (!pending.squashed.has(repo) && (pending.replayed[repo]?.length ?? 0) > 0) {
        tips[repo] = this.headSha(repo);
      }
    }
    return tips;
  }

  /**
   * Undoes a failed prepare so nothing unrecorded is left in the user's repos: removes the
   * worktrees made so far and deletes their run and slice branches. Best effort: a failing cleanup
   * step doesn't hide the original error.
   */
  private async rollBackPrepare(worktrees: readonly RepoBinding[]): Promise<void> {
    for (const binding of worktrees) {
      const branches = [binding.branch, ...Object.values(this.refs.get(binding.name)?.slices ?? {}).map(ref => ref.branch)];
      const source = this.git(binding.path);
      await source.removeWorktree(binding.worktree).catch(() => undefined);
      for (const branch of branches) {
        await source.deleteBranch(branch).catch(() => undefined);
      }
      this.refs.delete(binding.name);
      this.heads.delete(binding.name);
    }
  }

  /** Undoes a failed openSlice: each repo back on its previous head, the new slice branch deleted. */
  private async rollBackSlice(key: string, branch: string, repos: readonly string[], before: ReadonlyMap<string, Head>): Promise<void> {
    for (const repo of repos) {
      const binding = this.bindings.find(b => b.name === repo);
      if (binding === undefined) {
        continue;
      }
      const previous = before.get(repo) ?? { branch: binding.branch };
      const git = this.git(binding.worktree);
      await git.checkout(previous.branch).catch(() => undefined);
      await git.deleteBranch(branch).catch(() => undefined);
      this.heads.set(repo, previous);
      const refs = this.refs.get(repo);
      if (refs !== undefined) {
        this.refs.set(repo, { ...refs, slices: Object.fromEntries(Object.entries(refs.slices).filter(([slice]) => slice !== key)) });
      }
    }
  }

  /** The current branch state of every repo. */
  public tips(): Refs {
    return Object.fromEntries(this.refs);
  }

  private sliceBranchName(key: string): string {
    return `limnos/${this.request.runId}/${key}`;
  }

  /**
   * Checks a repo's real branch and HEAD against the recorded head: the SHA of commits the step
   * made itself on its head branch, or a failure when it left the branch or rewrote its history.
   */
  private async selfCommits(binding: RepoBinding): Promise<{ readonly ok: true; readonly sha?: string } | { readonly ok: false; readonly error: string }> {
    const git = this.git(binding.worktree);
    const expected = this.heads.get(binding.name)?.branch ?? binding.branch;
    const branch = await git.currentBranch();
    if (branch !== expected) {
      return { ok: false, error: `the step left branch \`${expected}\` in repo ${binding.name} (now on ${branch === undefined ? 'a detached HEAD' : `\`${branch}\``}); steps must not switch branches` };
    }
    const recorded = this.headSha(binding.name);
    const actual = await git.headSha();
    if (actual === recorded) {
      return { ok: true };
    }
    if (!await git.isAncestor(recorded, actual)) {
      return { ok: false, error: `the step rewrote branch \`${expected}\` in repo ${binding.name}: HEAD ${actual.slice(0, 7)} does not descend from the recorded ${recorded.slice(0, 7)}` };
    }
    return { ok: true, sha: actual };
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

  /** `limnos(<step>[/<slice-key>]): …` plus the run id and any replayed commits in the body. */
  private commitMessage(node: NodePath, replayed?: readonly string[]): string {
    const scope = node.slice !== undefined ? `${node.step}/${stepPathCodec.sliceKey(node.slice)}` : node.step;
    const subject = node.subStep !== undefined ? `changes from ${node.subStep}` : `changes from step ${node.step}`;
    const replay = replayed !== undefined && replayed.length > 0 ? `\n\nReplays ${replayed.map(sha => sha.slice(0, 7)).join(', ')}` : '';
    return `limnos(${scope}): ${subject}${replay}\n\nLimnos run ${this.request.runId}`;
  }
}

/** The message of the Committed event for commits a step made itself. */
const ADOPTED_MESSAGE = 'commits made by the step itself';

/** `a (x.txt, y.txt); b (its own commits up to 1ca7ae2)`: the repos, the step's own commits and the first few files each. */
function describe(changed: readonly { readonly binding: RepoBinding; readonly files: readonly string[]; readonly adopted?: string }[]): string {
  return changed.map(({ binding, files, adopted }) => {
    const parts = [...adopted !== undefined ? [`its own commits up to ${adopted.slice(0, 7)}`] : [], ...files.slice(0, 5), ...files.length > 5 ? ['…'] : []];
    return `${binding.name} (${parts.join(', ')})`;
  }).join('; ');
}
