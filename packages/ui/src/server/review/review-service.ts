/**
 * @mechanic pr-review
 * @responsibility Turn a run's repos into reviewable PRs: per repo the commits from the run's base to the top of its branches, each change tied to the node that made it, with dyffle's symbols and checks when the project supports them.
 * @hides Choosing the PR head from the run's refs (the last slice branch, else the run branch), reading git (log, diff, blame), attributing commits and lines to nodes, the background dyffle analysis and its on-disk cache, keeping built reviews in memory by run, repo, head, run and node state and checks status, and the plain-diff fallback for unsupported projects or a failed analysis.
 * @interface list(run id) → run review (a summary per repo) | undefined; review(run id, repo) → PR review | undefined. Both answer at once: checks still indexing are reported as such, with the plain diff.
 * @dependsOn engine-api, ui-api-contract
 * @rejected Reading `runs/` for the branch state: the engine's getRun and getRefs give it (r20). Running dyffle on the run's worktree: a running step changes it; temp worktrees at the commits are stable.
 */
import { parseUnifiedDiff } from 'dyffle';
import type { DiffFile } from 'dyffle';
import { stepPathCodec } from '@limnos/engine';
import type { Engine, RepoBinding, RepoRefs, Run, StepRun } from '@limnos/engine';
import type { PrReview, PrSummary, ReviewChecks, ReviewCommit, ReviewStep, RunReview } from '../../contract/ui-api-contract.js';
import type { AnalysisJobs } from './analysis-jobs.js';
import { GitRepo } from './git-repo.js';
import type { GitCommit, GitReader } from './git-repo.js';
import { LineAttribution } from './line-attribution.js';
import type { FileLines } from './line-attribution.js';
import { PrReviewBuilder } from './pr-review-builder.js';
import type { StepOrder } from './pr-review-builder.js';
import { ProjectSupport } from './project-support.js';
import type { Support } from './project-support.js';
import { StepAttribution } from './step-attribution.js';

/** How many PRs' git data (commits, parsed diff) stay in memory. */
const KEEP_GIT_DATA = 16;
/** How many built PR reviews stay in memory: a buddy turn and a Log fix reuse the review they see. */
const KEEP_REVIEWS = 8;

/** One repo of a run, resolved to a PR. */
interface Pr {
  readonly run: Run;
  readonly nodes: readonly StepRun[];
  readonly binding: RepoBinding;
  readonly headBranch: string;
  readonly headSha: string;
  readonly git: GitReader;
}

/** What git says about a PR; keyed by commits, so it never goes stale. */
interface GitData {
  readonly commits: readonly GitCommit[];
  readonly diff: readonly DiffFile[];
}

/** Builds PR reviews of runs (Facade over git, attribution, dyffle jobs and the builder). */
export class ReviewService {
  private readonly gitData = new Map<string, Promise<GitData>>();
  private readonly built = new Map<string, Promise<PrReview>>();
  private readonly support = new Map<string, Promise<Support>>();
  private readonly projects = new ProjectSupport();

  constructor(
    private readonly engine: Engine,
    private readonly jobs: AnalysisJobs,
    private readonly gitFor: (dir: string) => GitReader = dir => new GitRepo(dir),
  ) {}

  public async list(runId: string): Promise<RunReview | undefined> {
    const details = await this.engine.getRun(runId);
    if (details === undefined) {
      return undefined;
    }
    const refs = await this.engine.getRefs(runId);
    const prs: PrSummary[] = [];
    for (const binding of Object.values(details.run.repos)) {
      const pr = this.pr(details.run, details.steps, binding, refs?.[binding.name]);
      const data = await this.data(pr);
      const attribution = new StepAttribution(binding.name, pr.nodes, data.commits);
      const checks = await this.checks(pr, data);
      const counts = checks.status === 'ready' ? await this.counts(pr) : undefined;
      prs.push(this.summary(pr, data, attribution, checks, counts));
    }
    return { runId, runStatus: details.run.status, partial: details.run.status === 'running', prs };
  }

  public async review(runId: string, repo: string): Promise<PrReview | undefined> {
    const details = await this.engine.getRun(runId);
    const binding = details?.run.repos[repo];
    if (details === undefined || binding === undefined) {
      return undefined;
    }
    const pr = this.pr(details.run, details.steps, binding, await this.engine.getRefs(runId, repo));
    const data = await this.data(pr);
    const checks = await this.checks(pr, data);
    // Everything a built review depends on: the run's state, the head, the checks and the nodes that own commits.
    const key = [runId, repo, pr.headSha, details.run.status, checks.status, ...pr.nodes.map(n => `${n.path}:${n.status}:${n.commits[repo] ?? ''}`)].join('\0');
    let built = this.built.get(key);
    if (built === undefined) {
      built = this.build(pr, data, checks);
      // A failed build is not kept, so the next request tries again.
      built.catch(() => this.built.delete(key));
      remember(this.built, key, built, KEEP_REVIEWS);
    }
    const review = await built;
    // While indexing, the progress moves on without a rebuild.
    return checks.status === 'indexing' ? { ...review, summary: { ...review.summary, checks } } : review;
  }

  /** Builds one PR's review: blames every changed file, so it is kept (see {@link review}). */
  private async build(pr: Pr, data: GitData, ready: ReviewChecks): Promise<PrReview> {
    const { run, binding } = pr;
    const repo = binding.name;
    const runId = run.id;
    const attribution = new StepAttribution(repo, pr.nodes, data.commits);
    let checks = ready;
    const index = checks.status === 'ready' && data.diff.length > 0 ? await this.jobs.result(this.request(pr)) : undefined;
    if (checks.status === 'ready' && data.diff.length > 0 && index === undefined) {
      checks = { status: 'failed', message: 'the dyffle analysis is no longer in the cache' };
    }
    const lineAttribution = new LineAttribution(pr.git, binding.baseSha, pr.headSha, data.commits, attribution);
    const lines = new Map<string, FileLines>();
    for (const file of data.diff) {
      lines.set(file.path, await lineAttribution.of(file));
    }
    const builder = new PrReviewBuilder({ diff: data.diff, lines, order: this.order(pr.nodes), ...index !== undefined ? { index } : {} });
    const counts = builder.counts();
    return {
      runId,
      runStatus: run.status,
      summary: this.summary(pr, data, attribution, checks, counts),
      steps: await this.steps(pr, data.commits, attribution),
      commits: data.commits.map((commit): ReviewCommit => ({ sha: commit.sha, subject: commit.subject, step: attribution.stepOf(commit.sha) ?? null })),
      files: builder.files(),
      findings: builder.repoFindings(),
    };
  }

  /** The PR of a repo: the run's base commit to the top of its branches there. */
  private pr(run: Run, nodes: readonly StepRun[], binding: RepoBinding, refs: RepoRefs | undefined): Pr {
    // Slices stack in key order, and after a stack each repo stays on its top slice branch.
    const top = Object.keys(refs?.slices ?? {}).sort().at(-1);
    const slice = top === undefined ? undefined : refs?.slices[top];
    const head = slice ?? (refs !== undefined ? { branch: refs.branch, sha: refs.sha } : { branch: binding.branch, sha: binding.baseSha });
    // The source repo shares its objects and branches with the run's worktree; it is never changed.
    return { run, nodes, binding, headBranch: head.branch, headSha: head.sha, git: this.gitFor(binding.path) };
  }

  private data(pr: Pr): Promise<GitData> {
    const key = `${pr.binding.path}\0${pr.binding.baseSha}\0${pr.headSha}`;
    let data = this.gitData.get(key);
    if (data === undefined) {
      data = (async () => ({
        commits: await pr.git.commits(pr.binding.baseSha, pr.headSha),
        diff: parseUnifiedDiff(await pr.git.diff(pr.binding.baseSha, pr.headSha)),
      }))();
      // A failed read is not kept, so the next request tries again.
      data.catch(() => this.gitData.delete(key));
      remember(this.gitData, key, data, KEEP_GIT_DATA);
    }
    return data;
  }

  private async checks(pr: Pr, data: GitData): Promise<ReviewChecks> {
    const key = `${pr.binding.path}\0${pr.headSha}`;
    let support = this.support.get(key);
    if (support === undefined) {
      support = this.projects.at(pr.git, pr.headSha);
      remember(this.support, key, support, KEEP_GIT_DATA);
    }
    const supported = await support;
    if (!supported.supported) {
      return { status: 'unsupported', message: supported.reason };
    }
    if (data.diff.length === 0) {
      // Nothing changed: nothing to check, and no reason to index the base.
      return { status: 'ready' };
    }
    return this.jobs.checks(this.request(pr));
  }

  private async counts(pr: Pr): Promise<PrSummary['counts']> {
    const index = await this.jobs.result(this.request(pr));
    return new PrReviewBuilder({ diff: [], lines: new Map(), order: steps => [...steps], ...index !== undefined ? { index } : {} }).counts()
      ?? { symbols: { added: 0, modified: 0, removed: 0 }, brokenReferences: 0, signatureChanges: 0, moduleDependencies: 0, affectedRoutes: 0, untested: 0, needsLook: 0 };
  }

  private request(pr: Pr): { repoDir: string; nodeModulesFrom: string[]; base: string; head: string } {
    return { repoDir: pr.binding.path, nodeModulesFrom: [pr.binding.worktree, pr.binding.path], base: pr.binding.baseSha, head: pr.headSha };
  }

  private summary(pr: Pr, data: GitData, attribution: StepAttribution, checks: ReviewChecks, counts: PrSummary['counts']): PrSummary {
    const steps = new Set(data.commits.map(commit => attribution.stepOf(commit.sha)).filter(step => step !== undefined));
    return {
      repo: pr.binding.name,
      base: pr.binding.base,
      baseSha: pr.binding.baseSha,
      headBranch: pr.headBranch,
      headSha: pr.headSha,
      partial: pr.run.status === 'running',
      commits: data.commits.length,
      files: data.diff.length,
      additions: data.diff.reduce((sum, file) => sum + file.additions, 0),
      deletions: data.diff.reduce((sum, file) => sum + file.deletions, 0),
      steps: this.order(pr.nodes)(steps),
      checks,
      ...counts !== undefined ? { counts } : {},
    };
  }

  private async steps(pr: Pr, commits: readonly GitCommit[], attribution: StepAttribution): Promise<ReviewStep[]> {
    const byStep = new Map<string, string[]>();
    for (const commit of commits) {
      const step = attribution.stepOf(commit.sha);
      if (step !== undefined) {
        byStep.set(step, [...byStep.get(step) ?? [], commit.sha]);
      }
    }
    const steps: ReviewStep[] = [];
    for (const path of this.order(pr.nodes)(byStep.keys())) {
      const node = pr.nodes.find(candidate => candidate.path === path);
      if (node === undefined) {
        continue;
      }
      const sliceTitle = await this.sliceTitle(pr.run.id, path);
      steps.push({
        path,
        label: userLabel(path),
        kind: node.kind,
        status: node.status,
        ...sliceTitle !== undefined ? { sliceTitle } : {},
        commits: byStep.get(path) ?? [],
      });
    }
    return steps;
  }

  /**
   * A sub-step's slice title, from the slice list its stack read: the output its `foreach.slices`
   * names, through the engine (the run's snapshot pipeline, then that step's output).
   */
  private async sliceTitle(runId: string, path: string): Promise<string | undefined> {
    const parsed = stepPathCodec.parseStorage(path);
    if (!parsed.ok || parsed.value.slice === undefined) {
      return undefined;
    }
    const { step, slice } = parsed.value;
    const loaded = await this.engine.getRunPipeline(runId);
    const stack = loaded?.ok === true ? loaded.pipeline.steps.find(candidate => candidate.id === step) : undefined;
    if (stack?.kind !== 'stack') {
      return undefined;
    }
    const source = stack.foreach.slices;
    const text = await this.engine.readOutput(runId, { step: source.step }, source.output);
    try {
      const list = JSON.parse(text ?? '') as { slices?: { title?: unknown }[] };
      const title = list.slices?.[slice.index - 1]?.title;
      return typeof title === 'string' ? title : undefined;
    } catch {
      return undefined;
    }
  }

  private order(nodes: readonly StepRun[]): StepOrder {
    const order = new Map(nodes.map(node => [node.path, node.order]));
    return steps => [...new Set(steps)].sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
  }
}

/** `build/02-auth-api/implement` → `build:02/implement`; a path the codec can't parse stays as it is. */
function userLabel(path: string): string {
  const parsed = stepPathCodec.parseStorage(path);
  return parsed.ok ? stepPathCodec.format(parsed.value, 'user') : path;
}

/** Adds to a small insertion-ordered cache, dropping the oldest entries past `limit`. */
function remember<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
  map.set(key, value);
  for (const old of map.keys()) {
    if (map.size <= limit) {
      break;
    }
    map.delete(old);
  }
}
