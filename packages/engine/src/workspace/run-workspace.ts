/**
 * @mechanic run-workspace
 * @responsibility Own a run's workspace and branch layout across all its repos: worktrees, the run branch, slice branches, commits and the commit policy.
 * @hides A service per run, using git-client. Hides the workspace folder, branch naming (`limnos/<run-id>`, `limnos/<run-id>/<slice-key>`), which branch each repo's worktree is on, the commit message `limnos(<step>[/<slice>]): …`, and the policy check (commit none + changes = failure). Slice branches and restoring recorded SHAs arrive with the stack and rerun steps.
 * @interface create(run id, workspace dir, repo sources) → workspace with its repo bindings; prepare() → refs; commitStep(node, policy) → commits per repo or a policy failure; tips() → refs. Refs are recorded through an injected callback before their events are published.
 * @dependsOn git-client, repo-binding, refs, event-bus, step-path-codec
 * @rejected Git calls in the runners: branch naming and the per-repo stacking rule would live in three places and drift between run and rerun.
 * @invariant Never touches a repo's source checkout or its current branch.
 */
import { join } from 'node:path';
import type { EventPublisher } from '../events/event-bus.js';
import type { GitClientFactory } from '../git/git-client.js';
import type { RepoBinding, RepoSource } from '../run/repo-binding.js';
import type { Refs, RepoRefs } from '../run/refs.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { NodePath } from '../step-path/step-path.js';

/** Persists refs (run-store's `refs.json`); called before the matching events are published (r8). */
export type RefsRecorder = (refs: Refs) => Promise<void>;

export type CommitPolicy = 'auto' | 'none';

export type CommitOutcome =
  | { readonly ok: true; readonly commits: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly error: string };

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

  constructor(
    private readonly request: WorkspaceRequest,
    private readonly git: GitClientFactory,
    private readonly events: EventPublisher,
  ) {
    const branch = `limnos/${request.runId}`;
    this.bindings = request.repos.map(repo => ({ ...repo, worktree: join(request.workspaceDir, repo.name), branch }));
  }

  public get path(): string {
    return this.request.workspaceDir;
  }

  /** Creates a worktree per repo at `workspace/<repo>/`, on the run branch made from the repo's base commit. */
  public async prepare(): Promise<Refs> {
    for (const binding of this.bindings) {
      await this.git(binding.path).addWorktree(binding.worktree, binding.branch, binding.baseSha);
      this.refs.set(binding.name, { branch: binding.branch, sha: binding.baseSha, slices: {} });
    }
    await this.request.recordRefs(this.tips());
    for (const binding of this.bindings) {
      this.events.publish({ runId: this.request.runId, type: 'BranchCreated', repo: binding.name, branch: binding.branch, sha: binding.baseSha });
    }
    return this.tips();
  }

  /**
   * Applies a node's commit policy in every repo: `auto` commits each repo with changes, `none`
   * fails if any repo has changes.
   */
  public async commitStep(node: NodePath, policy: CommitPolicy): Promise<CommitOutcome> {
    const changed: { binding: RepoBinding; files: string[] }[] = [];
    for (const binding of this.bindings) {
      const files = await this.git(binding.worktree).changedFiles();
      if (files.length > 0) {
        changed.push({ binding, files });
      }
    }
    if (policy === 'none') {
      if (changed.length === 0) {
        return { ok: true, commits: {} };
      }
      const list = changed.map(({ binding, files }) => `${binding.name} (${files.slice(0, 5).join(', ')}${files.length > 5 ? ', …' : ''})`);
      return { ok: false, error: `the step has \`git.commit: none\` but changed files in ${list.join('; ')}` };
    }
    const message = this.commitMessage(node);
    const commits: Record<string, string> = {};
    for (const { binding } of changed) {
      const sha = await this.git(binding.worktree).commitAll(message);
      commits[binding.name] = sha;
      const current = this.refs.get(binding.name);
      this.refs.set(binding.name, { branch: binding.branch, slices: current?.slices ?? {}, sha });
    }
    if (changed.length > 0) {
      await this.request.recordRefs(this.tips());
    }
    const path = stepPathCodec.format(node, 'storage');
    for (const { binding } of changed) {
      const sha = commits[binding.name] ?? '';
      this.events.publish({ runId: this.request.runId, type: 'Committed', repo: binding.name, branch: binding.branch, sha, message, path });
    }
    return { ok: true, commits };
  }

  /** The current branch state of every repo. */
  public tips(): Refs {
    return Object.fromEntries(this.refs);
  }

  /** `limnos(<step>[/<slice-key>]): …` plus the run id in the body. */
  private commitMessage(node: NodePath): string {
    const scope = node.slice !== undefined ? `${node.step}/${stepPathCodec.sliceKey(node.slice)}` : node.step;
    const subject = node.subStep !== undefined ? `changes from ${node.subStep}` : `changes from step ${node.step}`;
    return `limnos(${scope}): ${subject}\n\nLimnos run ${this.request.runId}`;
  }
}
