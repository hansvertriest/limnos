/**
 * @mechanic pr-review
 * @responsibility Turn a run's repos into reviewable PRs, one per slice of a stack (slice n's branch against slice n−1's head, the first against the run's base) or one per repo without slices, each change tied to the node that made it, with dyffle's symbols and checks when the project supports them; and, for a rerun in parent mode, the same PRs each diffed against the parent's matching head.
 * @hides Choosing each PR's base and head from the run's refs (slice branches in key order, else the run branch), the PR ids (`<repo>`, `<repo>:<slice index>`) and the stable key each PR's review is stored under (a repo's first PR is `<repo>` before and after its first slice branch exists, and that id keeps finding it), the same in both modes; in parent mode, reading the parent's run and refs through engine-api (getRun, getRefs) and letting parent-baseline choose each PR's base, deciding `unchanged` when a matched PR's diff is empty and `carried` from the attribution (every changed line, or some, belongs to nodes of earlier slices), adding the dropped parent slices to the list with their titles from the parent's slice list; reading git (log, diff, blame), attributing commits and lines to nodes (on the head, so a line points at the node that made it in either mode: a patched, reforged, or reused node whose commit differs), the background dyffle analysis and its on-disk cache (keyed by base and head commits), keeping built reviews in memory by run, mode, repo, base SHA, head, run and node state and checks status, and the plain-diff fallback for unsupported projects or a failed analysis.
 * @interface list(run id, mode?) → run review (a summary per PR, in parent mode each with its parent comparison, and the dropped parent slices) | undefined; prs(run id, mode?) / pr(run id, PR id, mode?) → the resolved PRs (base and head per mode); review(run id, PR id, mode?) → PR review | undefined. mode is `whole` (the default) or `parent`; `parent` for a run without a parent answers undefined (no-parent). All answer at once: checks still indexing are reported as such, with the plain diff.
 * @dependsOn engine-api, ui-api-contract, parent-baseline, parent-comparison, review-mode
 * @rejected Reading `runs/` for the branch state: the engine's getRun and getRefs give it (r20). Running dyffle on the run's worktree: a running step changes it; temp worktrees at the commits are stable.
 */
import { parseUnifiedDiff } from 'dyffle';
import type { DiffFile } from 'dyffle';
import { stepPathCodec } from '@limnos/engine';
import type { Engine, RepoBinding, RepoRefs, Run, StepRun } from '@limnos/engine';
import type { DroppedSlice, ParentComparison, PrReview, PrSummary, ReviewChecks, ReviewCommit, ReviewMode, ReviewStep, RunReview } from '../../contract/ui-api-contract.js';
import type { AnalysisJobs } from './analysis-jobs.js';
import { diffOnlyIndex } from './diff-only-index.js';
import { GitRepo } from './git-repo.js';
import type { GitCommit, GitReader } from './git-repo.js';
import { LineAttribution } from './line-attribution.js';
import { ParentBaseline } from './parent-baseline.js';
import type { ParentBaselinePlan, PrBaseline } from './parent-baseline.js';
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

/** One PR of a run: a repo's slice branch against the slice before it, or a repo's whole run. */
export interface Pr {
  /** `<repo>` for a repo without slice branches, `<repo>:<slice index>` for a slice's PR. */
  readonly id: string;
  /**
   * What the PR's review (buddy log, comments) is stored under: stable for the whole run, while its
   * id is not (a repo is PR `<repo>` until its first slice branch exists, then `<repo>:<n>`). A
   * repo's first PR is `<repo>`, a later slice's PR its id.
   */
  readonly key: string;
  readonly run: Run;
  readonly nodes: readonly StepRun[];
  readonly binding: RepoBinding;
  /** What the PR is compared with: the previous slice's branch, else the run's base. */
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly headBranch: string;
  readonly headSha: string;
  /** The slice whose branch is the head (`02-auth-api` → index 2, id `auth-api`). */
  readonly slice?: { readonly key: string; readonly index: number; readonly id: string };
  readonly git: GitReader;
  /** The mode its base was chosen in: `whole`, or `parent` (then `baseline` says against what). */
  readonly mode: ReviewMode;
  /** In parent mode: the parent-baseline decision for this PR. */
  readonly baseline?: PrBaseline;
}

/** The PRs of a run in one mode, with the parent plan in parent mode. */
interface ResolvedPrs {
  readonly run: Run;
  readonly prs: readonly Pr[];
  readonly plan?: ParentBaselinePlan;
}

/** What git says about a PR; keyed by commits, so it never goes stale. */
interface GitData {
  readonly commits: readonly GitCommit[];
  readonly diff: readonly DiffFile[];
}

/** What dyffle's pages show for one PR (see {@link ReviewService.viewerIndex}). */
export interface ViewerIndex {
  /** The index as JSON: the merged index once the checks are ready, else a diff-only one. */
  readonly json: string;
  readonly title: string;
  readonly headSha: string;
  /** When this index was built (ISO), which dyffle's pages show as "updated …". */
  readonly generatedAt: string;
  readonly checks: ReviewChecks;
  /** Changes whenever the page should reload: the commits or the checks moved. */
  readonly version: string;
  readonly stats: { readonly files: number; readonly additions: number; readonly deletions: number; readonly symbols: number };
}

/** How many PRs' viewer indexes (JSON, up to tens of MB each) stay in memory. */
const KEEP_VIEWER_INDEXES = 4;

/** Builds PR reviews of runs (Facade over git, attribution, dyffle jobs and the builder). */
export class ReviewService {
  private readonly gitData = new Map<string, Promise<GitData>>();
  private readonly built = new Map<string, Promise<PrReview>>();
  private readonly support = new Map<string, Promise<Support>>();
  private readonly viewerJson = new Map<string, Promise<{ readonly json: string; readonly files: ReadonlySet<string>; readonly symbols: number; readonly generatedAt: string }>>();
  private readonly projects = new ProjectSupport();
  private readonly attributed = new Map<string, Promise<ReadonlyMap<string, FileLines>>>();
  /** The parent's nodes by run id, read with its run in parent mode, for the dropped slices' titles. */
  private readonly parentNodes = new Map<string, readonly StepRun[]>();

  constructor(
    private readonly engine: Engine,
    private readonly jobs: AnalysisJobs,
    private readonly gitFor: (dir: string) => GitReader = dir => new GitRepo(dir),
  ) {}

  public async list(runId: string, mode: ReviewMode = 'whole'): Promise<RunReview | undefined> {
    const resolved = await this.resolve(runId, mode);
    if (resolved === undefined) {
      return undefined;
    }
    const { run, plan } = resolved;
    const prs: PrSummary[] = [];
    for (const pr of resolved.prs) {
      const data = await this.data(pr);
      const attribution = new StepAttribution(pr.binding.name, pr.nodes, data.commits);
      const checks = await this.checks(pr, data);
      const counts = checks.status === 'ready' ? await this.counts(pr) : undefined;
      const lines = pr.baseline !== undefined ? await this.lines(pr, data, attribution) : undefined;
      prs.push(await this.summary(pr, data, attribution, checks, counts, lines));
    }
    return {
      runId,
      runStatus: run.status,
      partial: run.status === 'running' || run.status === 'paused',
      prs,
      ...run.parent !== undefined ? { parentRunId: run.parent } : {},
      ...mode === 'parent' ? { mode, dropped: await this.dropped(plan) } : {},
    };
  }

  /** The PRs of a run in order (repo by repo, slices in stack order); undefined for an unknown run, or parent mode on a run without a parent. */
  public async prs(runId: string, mode: ReviewMode = 'whole'): Promise<readonly Pr[] | undefined> {
    return (await this.resolve(runId, mode))?.prs;
  }

  /**
   * One PR of a run by its id, or by its key: `<repo>` stays the repo's first PR once its slice
   * branches exist, so a page or buddy opened before then follows it. Undefined for an unknown run or PR.
   */
  public async pr(runId: string, prId: string, mode: ReviewMode = 'whole'): Promise<Pr | undefined> {
    const prs = await this.prs(runId, mode);
    return prs?.find(pr => pr.id === prId) ?? prs?.find(pr => pr.key === prId);
  }

  public async review(runId: string, prId: string, mode: ReviewMode = 'whole'): Promise<PrReview | undefined> {
    const pr = await this.pr(runId, prId, mode);
    if (pr === undefined) {
      return undefined;
    }
    const data = await this.data(pr);
    const checks = await this.checks(pr, data);
    // Everything a built review depends on: the mode, the run's state, the commits, the checks and the nodes that own commits (r4).
    const key = [this.stateKey(pr), checks.status].join('\0');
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

  /**
   * The index dyffle's pages read for a PR: its merged index once the checks are ready, else (while
   * indexing, after a failure, or in a project dyffle doesn't support) a diff-only index, so the
   * diff view opens at once. Undefined for an unknown run or PR.
   */
  public async viewerIndex(runId: string, prId: string, mode: ReviewMode = 'whole'): Promise<ViewerIndex | undefined> {
    const pr = await this.pr(runId, prId, mode);
    if (pr === undefined) {
      return undefined;
    }
    const data = await this.data(pr);
    const checks = await this.checks(pr, data);
    const built = await this.viewerData(pr, data, checks);
    return {
      json: built.json,
      title: await this.title(pr),
      headSha: pr.headSha,
      generatedAt: built.generatedAt,
      checks,
      version: [pr.mode, pr.baseSha, pr.headSha, checks.status].join(':'),
      stats: {
        files: data.diff.length,
        additions: data.diff.reduce((sum, file) => sum + file.additions, 0),
        deletions: data.diff.reduce((sum, file) => sum + file.deletions, 0),
        symbols: built.symbols,
      },
    };
  }

  /**
   * A file's text at the PR's head, for dyffle's `source.json`: only files of the PR's index (the
   * changed files, and with the checks ready every indexed file), never a removed one.
   */
  public async source(runId: string, prId: string, path: string, mode: ReviewMode = 'whole'): Promise<string | undefined> {
    const pr = await this.pr(runId, prId, mode);
    if (pr === undefined) {
      return undefined;
    }
    const data = await this.data(pr);
    const built = await this.viewerData(pr, data, await this.checks(pr, data));
    return built.files.has(path) ? pr.git.show(pr.headSha, path) : undefined;
  }

  /** Resolves when the PR's dyffle analysis, if one runs, has ended. */
  public async settled(runId: string, prId: string, mode: ReviewMode = 'whole'): Promise<void> {
    const pr = await this.pr(runId, prId, mode);
    if (pr !== undefined) {
      await this.jobs.settled(this.request(pr));
    }
  }

  /**
   * The run's PRs in a mode: today's PRs, and in parent mode the same PRs rebased by parent-baseline
   * on the parent's matching heads (r2: nothing else reads the parent's refs for the review). The
   * parent comes from the engine's getRun and getRefs only (r8). Undefined for an unknown run, or
   * parent mode on a run without a parent (r7).
   */
  private async resolve(runId: string, mode: ReviewMode): Promise<ResolvedPrs | undefined> {
    const details = await this.engine.getRun(runId);
    if (details === undefined || (mode === 'parent' && details.run.parent === undefined)) {
      return undefined;
    }
    const refs = await this.engine.getRefs(runId);
    const whole = Object.values(details.run.repos).flatMap(binding => this.prsOf(details.run, details.steps, binding, refs?.[binding.name]));
    const parentId = details.run.parent;
    if (mode === 'whole' || parentId === undefined) {
      return { run: details.run, prs: whole };
    }
    const parent = await this.engine.getRun(parentId);
    if (parent === undefined) {
      return undefined;
    }
    const plan = new ParentBaseline().plan(
      { run: details.run, refs },
      whole.map(pr => ({ id: pr.id, repo: pr.binding.name, baseBranch: pr.baseBranch, baseSha: pr.baseSha, ...pr.slice !== undefined ? { sliceKey: pr.slice.key } : {} })),
      { run: parent.run, refs: await this.engine.getRefs(parentId) },
    );
    this.parentNodes.set(parentId, parent.steps);
    const prs = whole.map((pr): Pr => {
      const baseline = plan.prs.get(pr.id);
      return baseline === undefined ? pr : { ...pr, mode, baseline, baseBranch: baseline.baseBranch, baseSha: baseline.baseSha };
    });
    return { run: details.run, prs, plan };
  }

  /** The dropped parent slices as the wire lists them, each titled from the parent's slice list. */
  private async dropped(plan: ParentBaselinePlan | undefined): Promise<DroppedSlice[]> {
    if (plan === undefined) {
      return [];
    }
    const nodes = this.parentNodes.get(plan.parentRunId) ?? [];
    const dropped: DroppedSlice[] = [];
    for (const slice of plan.dropped) {
      const title = await this.sliceTitleOf(plan.parentRunId, nodes, slice.sliceKey);
      dropped.push({ repo: slice.repo, sliceId: slice.sliceId, parentPr: slice.parentPr, index: slice.index, ...title !== undefined ? { title } : {} });
    }
    return dropped;
  }

  /** What a PR's built review and line attribution depend on, mode and base included (r4). */
  private stateKey(pr: Pr): string {
    const repo = pr.binding.name;
    return [pr.run.id, pr.id, pr.mode, pr.baseSha, pr.headSha, pr.run.status, ...pr.nodes.map(n => `${n.path}:${n.status}:${n.commits[repo] ?? ''}`)].join('\0');
  }

  /** Every changed file's lines tied to nodes, blamed on the head (r5); kept, as blame is the costly part. */
  private lines(pr: Pr, data: GitData, attribution: StepAttribution): Promise<ReadonlyMap<string, FileLines>> {
    const key = this.stateKey(pr);
    let lines = this.attributed.get(key);
    if (lines === undefined) {
      lines = (async () => {
        const lineAttribution = new LineAttribution(pr.git, pr.baseSha, pr.headSha, data.commits, attribution);
        const map = new Map<string, FileLines>();
        for (const file of data.diff) {
          map.set(file.path, await lineAttribution.of(file));
        }
        return map;
      })();
      lines.catch(() => this.attributed.delete(key));
      remember(this.attributed, key, lines, KEEP_REVIEWS);
    }
    return lines;
  }

  private viewerData(pr: Pr, data: GitData, checks: ReviewChecks): Promise<{ readonly json: string; readonly files: ReadonlySet<string>; readonly symbols: number; readonly generatedAt: string }> {
    const ready = checks.status === 'ready' && data.diff.length > 0;
    const key = [pr.binding.path, pr.mode, pr.baseSha, pr.headSha, ready ? 'merged' : 'diff'].join('\0');
    let built = this.viewerJson.get(key);
    if (built === undefined) {
      built = (async () => {
        const changed = data.diff.filter(file => file.status !== 'removed').map(file => file.path);
        const index = ready ? await this.jobs.result(this.request(pr)) : undefined;
        if (index !== undefined) {
          const symbols = index.nodes.filter(node => node.change !== undefined && node.kind !== 'file').length;
          return { json: JSON.stringify(index), files: new Set([...changed, ...index.files.map(file => file.path)]), symbols, generatedAt: new Date().toISOString() };
        }
        const plain = diffOnlyIndex(data.diff, { title: await this.title(pr), baseRef: pr.baseBranch, baseCommit: pr.baseSha, headCommit: pr.headSha, root: pr.binding.path });
        return { json: JSON.stringify(plain), files: new Set(changed), symbols: 0, generatedAt: new Date().toISOString() };
      })();
      built.catch(() => this.viewerJson.delete(key));
      remember(this.viewerJson, key, built, KEEP_VIEWER_INDEXES);
    }
    return built;
  }

  /** How a PR is named: `a · 2. API` for a slice's PR, else the repo. */
  public async title(pr: Pr): Promise<string> {
    if (pr.slice === undefined) {
      return pr.binding.name;
    }
    const title = await this.sliceTitleOf(pr.run.id, pr.nodes, pr.slice.key);
    return `${pr.binding.name} · ${pr.slice.index}. ${title ?? pr.slice.id}`;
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
    const lines = await this.lines(pr, data, attribution);
    const builder = new PrReviewBuilder({ diff: data.diff, lines, order: this.order(pr.nodes), ...index !== undefined ? { index } : {} });
    const counts = builder.counts();
    return {
      runId,
      runStatus: run.status,
      summary: await this.summary(pr, data, attribution, checks, counts, lines),
      steps: await this.steps(pr, data.commits, attribution),
      commits: data.commits.map((commit): ReviewCommit => ({ sha: commit.sha, subject: commit.subject, step: attribution.stepOf(commit.sha) ?? null })),
      files: builder.files(),
      findings: builder.repoFindings(),
    };
  }

  /**
   * The PRs of one repo. A repo with slice branches has one per slice, in stack order: slice n's
   * branch against slice n−1's head, the first one against the run's base. After a stack the repo
   * stays on its top slice branch, so later steps' commits are in the last PR. A repo without slice
   * branches has one PR: the run's base to the run branch.
   */
  private prsOf(run: Run, nodes: readonly StepRun[], binding: RepoBinding, refs: RepoRefs | undefined): Pr[] {
    // The source repo shares its objects and branches with the run's worktree; it is never changed.
    const git = this.gitFor(binding.path);
    const common = { run, nodes, binding, git, mode: 'whole' as const };
    const keys = Object.keys(refs?.slices ?? {}).sort();
    if (refs === undefined || keys.length === 0) {
      const head = refs !== undefined ? { branch: refs.branch, sha: refs.sha } : { branch: binding.branch, sha: binding.baseSha };
      return [{ ...common, id: binding.name, key: binding.name, baseBranch: binding.base, baseSha: binding.baseSha, headBranch: head.branch, headSha: head.sha }];
    }
    let base = { branch: binding.base, sha: binding.baseSha };
    const prs: Pr[] = [];
    for (const key of keys) {
      const head = refs.slices[key];
      const parsed = /^(\d+)-(.+)$/.exec(key);
      if (head === undefined || parsed === null) {
        continue;
      }
      const index = Number(parsed[1]);
      const id = `${binding.name}:${index}`;
      prs.push({ ...common, id, key: prs.length === 0 ? binding.name : id, baseBranch: base.branch, baseSha: base.sha, headBranch: head.branch, headSha: head.sha, slice: { key, index, id: parsed[2] ?? '' } });
      base = head;
    }
    return prs;
  }

  private data(pr: Pr): Promise<GitData> {
    const key = `${pr.binding.path}\0${pr.baseSha}\0${pr.headSha}`;
    let data = this.gitData.get(key);
    if (data === undefined) {
      data = (async () => ({
        commits: await pr.git.commits(pr.baseSha, pr.headSha),
        diff: parseUnifiedDiff(await pr.git.diff(pr.baseSha, pr.headSha)),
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
    return { repoDir: pr.binding.path, nodeModulesFrom: [pr.binding.worktree, pr.binding.path], base: pr.baseSha, head: pr.headSha };
  }

  private async summary(pr: Pr, data: GitData, attribution: StepAttribution, checks: ReviewChecks, counts: PrSummary['counts'], lines?: ReadonlyMap<string, FileLines>): Promise<PrSummary> {
    const steps = new Set(data.commits.map(commit => attribution.stepOf(commit.sha)).filter(step => step !== undefined));
    const title = pr.slice !== undefined ? await this.sliceTitleOf(pr.run.id, pr.nodes, pr.slice.key) : undefined;
    return {
      id: pr.id,
      repo: pr.binding.name,
      ...pr.slice !== undefined ? { slice: { index: pr.slice.index, key: pr.slice.key, id: pr.slice.id, ...title !== undefined ? { title } : {} } } : {},
      base: pr.baseBranch,
      baseSha: pr.baseSha,
      headBranch: pr.headBranch,
      headSha: pr.headSha,
      partial: pr.run.status === 'running' || pr.run.status === 'paused',
      commits: data.commits.length,
      files: data.diff.length,
      additions: data.diff.reduce((sum, file) => sum + file.additions, 0),
      deletions: data.diff.reduce((sum, file) => sum + file.deletions, 0),
      steps: this.order(pr.nodes)(steps),
      checks,
      ...counts !== undefined ? { counts } : {},
      ...pr.baseline !== undefined ? { parent: this.comparison(pr, pr.baseline, data, lines) } : {},
    };
  }

  /**
   * How a PR in parent mode compares with the parent: `unchanged` when its diff against the parent's
   * head is empty (not only when the SHAs are equal), and `carried` from the line attribution: how
   * many changed lines belong to nodes of other slices than the PR's own (q1, option A).
   */
  private comparison(pr: Pr, baseline: PrBaseline, data: GitData, lines: ReadonlyMap<string, FileLines> | undefined): ParentComparison {
    const relation = baseline.relation === 'new' ? 'new' : data.diff.length === 0 ? 'unchanged' : 'compared';
    return {
      parentRunId: baseline.parentRef?.runId ?? pr.run.parent ?? '',
      relation,
      ...baseline.parentRef !== undefined ? { parentBranch: baseline.parentRef.branch, parentSha: baseline.parentRef.sha } : {},
      carried: relation === 'compared' ? carried(pr, lines) : 'none',
      ...baseline.baseMismatch !== undefined ? { baseMismatch: baseline.baseMismatch } : {},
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

  /** The title of the slice with this key, through one of its sub-steps. */
  private async sliceTitleOf(runId: string, nodes: readonly StepRun[], key: string): Promise<string | undefined> {
    const node = nodes.find(candidate => candidate.path.split('/')[1] === key);
    return node === undefined ? undefined : this.sliceTitle(runId, node.path);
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

/**
 * Whether a slice PR's attributed lines belong to nodes of other slices: none, some, or only those.
 * A PR without a slice carries nothing.
 */
function carried(pr: Pr, lines: ReadonlyMap<string, FileLines> | undefined): ParentComparison['carried'] {
  if (pr.slice === undefined || lines === undefined) {
    return 'none';
  }
  const steps = new Set([...lines.values()].flatMap(file => [...file.steps]));
  const own = pr.slice.key;
  // A node of another slice (`build/01-model/implement` in PR 2); a top-level node is no slice's.
  const other = [...steps].filter(step => {
    const key = step.split('/')[1];
    return key !== undefined && /^\d+-/.test(key) && key !== own;
  });
  if (other.length === 0) {
    return 'none';
  }
  return other.length === steps.size ? 'only' : 'some';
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
