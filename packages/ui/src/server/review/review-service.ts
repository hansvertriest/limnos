/**
 * @mechanic pr-review
 * @responsibility Turn a run's repos into reviewable PRs, one per slice of a stack (slice n's branch against slice n−1's head, the first against the run's base) or one per repo without slices, each change tied to the node that made it, with dyffle's symbols and checks when the project supports them.
 * @hides Choosing each PR's head from the run's refs (slice branches in key order, else the run branch) and asking pr-base-selector for its base under the review base asked (the run's default when none is), the PR ids (`<repo>`, `<repo>:<slice index>`) and the stable key each PR's review is stored under (a repo's first PR is `<repo>` before and after its first slice branch exists, and that id keeps finding it), reading git (log, diff, blame), attributing commits and lines to nodes (against a base outside the head's history, a parent run's tip or its slice replayed: the diff of the two trees, the head's commits the parent's real tip doesn't hold, by change (patch-id), not SHA, so a replayed commit is held while one whose replay the agent had to resolve has a new patch and counts as unheld, and no reverse blame), keeping which commits exist and which replays were made by SHA, so a poll spawns no git for them, the background dyffle analysis and its on-disk cache, keeping built reviews in memory by run, repo, base and head SHA (never the base kind), run and node state and checks status, and the plain-diff fallback for unsupported projects or a failed analysis.
 * @interface list(run id, base?) → run review (the base offer and the base shown, a summary per PR with its resolved base) | undefined; prs(run id, base?) / pr(run id, PR id, base?) → the resolved PRs; review(run id, PR id, base?) → PR review | undefined; viewerIndex / source / settled (…, base?). A missing base is the run's default; a base the run doesn't offer throws ReviewBaseUnavailable. The PR ids and stable keys are the same under every base. Both answer at once: checks still indexing are reported as such, with the plain diff.
 * @dependsOn engine-api, ui-api-contract, pr-base-selector, review-base
 * @rejected Reading `runs/` for the branch state: the engine's getRun and getRefs give it (r20). Running dyffle on the run's worktree: a running step changes it; temp worktrees at the commits are stable.
 */
import { parseUnifiedDiff } from 'dyffle';
import type { DiffFile } from 'dyffle';
import { stepPathCodec } from '@limnos/engine';
import type { Engine, RepoBinding, RepoRefs, Run, StepRun } from '@limnos/engine';
import type { PrReview, PrSummary, ResolvedReviewBase, ReviewBase, ReviewChecks, ReviewCommit, ReviewStep, RunReview } from '../../contract/ui-api-contract.js';
import type { AnalysisJobs } from './analysis-jobs.js';
import { diffOnlyIndex } from './diff-only-index.js';
import { GitRepo } from './git-repo.js';
import type { GitCommit, GitReader } from './git-repo.js';
import { LineAttribution } from './line-attribution.js';
import type { FileLines } from './line-attribution.js';
import { PrBaseSelector } from './pr-base-selector.js';
import type { BaseGit, RunBases } from './pr-base-selector.js';
import { PrReviewBuilder } from './pr-review-builder.js';
import type { StepOrder } from './pr-review-builder.js';
import { ProjectSupport } from './project-support.js';
import type { Support } from './project-support.js';
import { StepAttribution } from './step-attribution.js';

/** How many PRs' git data (commits, parsed diff) stay in memory. */
const KEEP_GIT_DATA = 16;
/** How many known commits and replayed bases stay in memory (SHAs only, so cheap). */
const KEEP_KNOWN_COMMITS = 512;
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
  /** What the PR is compared with under the review base asked: see {@link resolvedBase}. */
  readonly baseBranch: string;
  readonly baseSha: string;
  /** The review base asked, the one used and why they differ (pr-base-selector decides). */
  readonly resolvedBase: ResolvedReviewBase;
  /**
   * The real commit whose history says which of the head's commits are already there: `baseSha`,
   * except for a replayed parent slice (a synthetic commit), where it is the parent's slice tip.
   */
  readonly heldSha: string;
  /** The run base (the previous slice's branch, else the run's base), which the PR's commits are owned from. */
  readonly runBase: { readonly branch: string; readonly sha: string };
  readonly headBranch: string;
  readonly headSha: string;
  /** The slice whose branch is the head (`02-auth-api` → index 2, id `auth-api`). */
  readonly slice?: { readonly key: string; readonly index: number; readonly id: string };
  readonly git: GitReader;
}

/** What git says about a PR; keyed by commits, so it never goes stale. */
interface GitData {
  /** The head's commits the base doesn't hold, oldest first. */
  readonly commits: readonly GitCommit[];
  /** The diff of the base's tree and the head's (never from their merge-base). */
  readonly diff: readonly DiffFile[];
  /** The PR's commits from the run base, oldest first: what tells which node made a commit. */
  readonly history: readonly GitCommit[];
  /** Whether the base is in the head's history (a parent's tip often isn't, after a patch). */
  readonly baseIsAncestor: boolean;
}

/** A review base the run doesn't offer: `parent` for a run without a (readable) parent. */
export class ReviewBaseUnavailable extends Error {}

/** What dyffle's pages show for one PR (see {@link ReviewService.viewerIndex}). */
export interface ViewerIndex {
  /** The index as JSON: the merged index once the checks are ready, else a diff-only one. */
  readonly json: string;
  readonly title: string;
  /** The commit the PR is compared with under the base asked (what a comment on a removed line was made against). */
  readonly baseSha: string;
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
  private readonly existing = new Map<string, true>();
  private readonly replays = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly engine: Engine,
    private readonly jobs: AnalysisJobs,
    private readonly gitFor: (dir: string) => GitReader = dir => new GitRepo(dir),
    private readonly selector: PrBaseSelector = new PrBaseSelector(engine),
  ) {}

  public async list(runId: string, base?: ReviewBase): Promise<RunReview | undefined> {
    const resolved = await this.resolveRun(runId, base);
    if (resolved === undefined) {
      return undefined;
    }
    const { run, bases, shown, prs: all } = resolved;
    const prs: PrSummary[] = [];
    for (const pr of all) {
      const data = await this.data(pr);
      const attribution = new StepAttribution(pr.binding.name, pr.nodes, data.history);
      const checks = await this.checks(pr, data);
      const counts = checks.status === 'ready' ? await this.counts(pr) : undefined;
      prs.push(await this.summary(pr, data, attribution, checks, counts));
    }
    return { runId, base: { ...bases.offer, shown }, runStatus: run.status, partial: run.status === 'running' || run.status === 'paused', prs };
  }

  /**
   * The PRs of a run in order (repo by repo, slices in stack order), each with its base under
   * `base` (the run's default when absent); undefined for an unknown run.
   */
  public async prs(runId: string, base?: ReviewBase): Promise<readonly Pr[] | undefined> {
    return (await this.resolveRun(runId, base))?.prs;
  }

  /** A run's PRs under a review base, with its offer; throws ReviewBaseUnavailable for a base it doesn't offer. */
  private async resolveRun(runId: string, asked: ReviewBase | undefined): Promise<{ run: Run; bases: RunBases; shown: ReviewBase; prs: Pr[] } | undefined> {
    const details = await this.engine.getRun(runId);
    if (details === undefined) {
      return undefined;
    }
    const bases = await this.selector.forRun(details.run);
    const choice = bases.choose(asked);
    if (!choice.ok) {
      throw new ReviewBaseUnavailable(choice.message);
    }
    const refs = await this.engine.getRefs(runId);
    const prs: Pr[] = [];
    for (const binding of Object.values(details.run.repos)) {
      prs.push(...await this.prsOf(details.run, details.steps, binding, refs?.[binding.name], bases, choice.base));
    }
    return { run: details.run, bases, shown: choice.base, prs };
  }

  /**
   * One PR of a run by its id, or by its key: `<repo>` stays the repo's first PR once its slice
   * branches exist, so a page or buddy opened before then follows it. Undefined for an unknown run or PR.
   */
  public async pr(runId: string, prId: string, base?: ReviewBase): Promise<Pr | undefined> {
    const prs = await this.prs(runId, base);
    return prs?.find(pr => pr.id === prId) ?? prs?.find(pr => pr.key === prId);
  }

  public async review(runId: string, prId: string, base?: ReviewBase): Promise<PrReview | undefined> {
    const pr = await this.pr(runId, prId, base);
    if (pr === undefined) {
      return undefined;
    }
    const repo = pr.binding.name;
    const data = await this.data(pr);
    const checks = await this.checks(pr, data);
    // Everything a built review depends on: the run's state, the commits (by SHA, never the base kind), the checks and the nodes that own commits.
    const key = [runId, prId, pr.baseSha, pr.runBase.sha, pr.headSha, pr.run.status, checks.status, ...pr.nodes.map(n => `${n.path}:${n.status}:${n.commits[repo] ?? ''}`)].join('\0');
    let built = this.built.get(key);
    if (built === undefined) {
      built = this.build(pr, data, checks);
      // A failed build is not kept, so the next request tries again.
      built.catch(() => this.built.delete(key));
      remember(this.built, key, built, KEEP_REVIEWS);
    }
    const review = await built;
    // The same commits can be asked as another base (`parent` falling back to `run`): the summary says which.
    const sameBase = review.summary.base === pr.baseBranch && JSON.stringify(review.summary.resolvedBase) === JSON.stringify(pr.resolvedBase);
    // While indexing, the progress moves on without a rebuild.
    if (sameBase && checks.status !== 'indexing') {
      return review;
    }
    const summary = { ...review.summary, base: pr.baseBranch, resolvedBase: pr.resolvedBase };
    return { ...review, summary: checks.status === 'indexing' ? { ...summary, checks } : summary };
  }

  /**
   * The index dyffle's pages read for a PR: its merged index once the checks are ready, else (while
   * indexing, after a failure, or in a project dyffle doesn't support) a diff-only index, so the
   * diff view opens at once. Undefined for an unknown run or PR.
   */
  public async viewerIndex(runId: string, prId: string, base?: ReviewBase): Promise<ViewerIndex | undefined> {
    const pr = await this.pr(runId, prId, base);
    if (pr === undefined) {
      return undefined;
    }
    const data = await this.data(pr);
    const checks = await this.checks(pr, data);
    const built = await this.viewerData(pr, data, checks);
    return {
      json: built.json,
      title: await this.title(pr),
      baseSha: pr.baseSha,
      headSha: pr.headSha,
      generatedAt: built.generatedAt,
      checks,
      version: [pr.baseSha, pr.headSha, checks.status].join(':'),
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
  public async source(runId: string, prId: string, path: string, base?: ReviewBase): Promise<string | undefined> {
    const pr = await this.pr(runId, prId, base);
    if (pr === undefined) {
      return undefined;
    }
    const data = await this.data(pr);
    const built = await this.viewerData(pr, data, await this.checks(pr, data));
    return built.files.has(path) ? pr.git.show(pr.headSha, path) : undefined;
  }

  /** Resolves when the PR's dyffle analysis, if one runs, has ended. */
  public async settled(runId: string, prId: string, base?: ReviewBase): Promise<void> {
    const pr = await this.pr(runId, prId, base);
    if (pr !== undefined) {
      await this.jobs.settled(this.request(pr));
    }
  }

  private viewerData(pr: Pr, data: GitData, checks: ReviewChecks): Promise<{ readonly json: string; readonly files: ReadonlySet<string>; readonly symbols: number; readonly generatedAt: string }> {
    const ready = checks.status === 'ready' && data.diff.length > 0;
    const key = [pr.binding.path, pr.baseSha, pr.headSha, ready ? 'merged' : 'diff'].join('\0');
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
    const attribution = new StepAttribution(repo, pr.nodes, data.history);
    let checks = ready;
    const index = checks.status === 'ready' && data.diff.length > 0 ? await this.jobs.result(this.request(pr)) : undefined;
    if (checks.status === 'ready' && data.diff.length > 0 && index === undefined) {
      checks = { status: 'failed', message: 'the dyffle analysis is no longer in the cache' };
    }
    const lineAttribution = new LineAttribution(pr.git, pr.baseSha, pr.headSha, data.commits, attribution, data.baseIsAncestor);
    const lines = new Map<string, FileLines>();
    for (const file of data.diff) {
      lines.set(file.path, await lineAttribution.of(file));
    }
    const builder = new PrReviewBuilder({ diff: data.diff, lines, order: this.order(pr.nodes), ...index !== undefined ? { index } : {} });
    const counts = builder.counts();
    return {
      runId,
      runStatus: run.status,
      summary: await this.summary(pr, data, attribution, checks, counts),
      steps: await this.steps(pr, data.commits, attribution),
      commits: data.commits.map((commit): ReviewCommit => ({ sha: commit.sha, subject: commit.subject, step: attribution.stepOf(commit.sha) ?? null })),
      files: builder.files(),
      findings: builder.repoFindings(),
    };
  }

  /**
   * The PRs of one repo. A repo with slice branches has one per slice, in stack order, its head the
   * slice's branch. After a stack the repo stays on its top slice branch, so later steps' commits
   * are in the last PR. A repo without slice branches has one PR, its head the run branch. Each
   * PR's base is pr-base-selector's choice under `base`.
   */
  private async prsOf(run: Run, nodes: readonly StepRun[], binding: RepoBinding, refs: RepoRefs | undefined, bases: RunBases, base: ReviewBase): Promise<Pr[]> {
    // The source repo shares its objects and branches with the run's worktree; it is never changed.
    const git = this.gitFor(binding.path);
    const common = { run, nodes, binding, git };
    const baseGit = this.baseGit(binding.path, git);
    const withBase = async (position: { slice?: { key: string; id: string } }): Promise<Pick<Pr, 'baseBranch' | 'baseSha' | 'resolvedBase' | 'heldSha' | 'runBase'>> => {
      const at = { binding, refs, ...position };
      const chosen = await bases.resolve(at, base, baseGit);
      const runBase = base === 'run' ? chosen : await bases.resolve(at, 'run', baseGit);
      return { baseBranch: chosen.branch, baseSha: chosen.resolved.sha, resolvedBase: chosen.resolved, heldSha: chosen.held, runBase: { branch: runBase.branch, sha: runBase.resolved.sha } };
    };
    const keys = Object.keys(refs?.slices ?? {}).sort();
    if (refs === undefined || keys.length === 0) {
      const head = refs !== undefined ? { branch: refs.branch, sha: refs.sha } : { branch: binding.branch, sha: binding.baseSha };
      return [{ ...common, id: binding.name, key: binding.name, ...await withBase({}), headBranch: head.branch, headSha: head.sha }];
    }
    const prs: Pr[] = [];
    for (const key of keys) {
      const head = refs.slices[key];
      const parsed = /^(\d+)-(.+)$/.exec(key);
      if (head === undefined || parsed === null) {
        continue;
      }
      const index = Number(parsed[1]);
      const id = `${binding.name}:${index}`;
      const slice = { key, index, id: parsed[2] ?? '' };
      prs.push({ ...common, id, key: prs.length === 0 ? binding.name : id, ...await withBase({ slice }), headBranch: head.branch, headSha: head.sha, slice });
    }
    return prs;
  }

  /**
   * What pr-base-selector reads of a repo, kept by commit: a commit that exists stays (a missing one
   * is asked again), and a replay of the same three commits is the same commit, so the viewer's poll
   * spawns no git for either.
   */
  private baseGit(dir: string, git: GitReader): BaseGit {
    return {
      commitExists: async sha => {
        const key = `${dir}\0${sha}`;
        if (this.existing.has(key)) {
          return true;
        }
        const exists = await git.commitExists(sha);
        if (exists) {
          remember(this.existing, key, true, KEEP_KNOWN_COMMITS);
        }
        return exists;
      },
      replay: (from, onto, tip) => {
        const key = [dir, from, onto, tip].join('\0');
        let replayed = this.replays.get(key);
        if (replayed === undefined) {
          replayed = git.replay(from, onto, tip);
          remember(this.replays, key, replayed, KEEP_KNOWN_COMMITS);
        }
        return replayed;
      },
    };
  }

  private data(pr: Pr): Promise<GitData> {
    const key = [pr.binding.path, pr.baseSha, pr.heldSha, pr.runBase.sha, pr.headSha].join('\0');
    let data = this.gitData.get(key);
    if (data === undefined) {
      data = (async (): Promise<GitData> => {
        const { git, baseSha, heldSha, headSha, runBase } = pr;
        const history = await git.commits(runBase.sha, headSha);
        const diff = parseDiff(await git.diff(baseSha, headSha));
        if (baseSha === runBase.sha) {
          return { commits: history, diff, history, baseIsAncestor: true };
        }
        // Another base (a parent run's tip, or its slice replayed): the head's commits the parent
        // doesn't hold. A patch replays the parent's commits with new SHAs, so those are told apart
        // by their change, not their SHA; a replayed base is never in the head's history.
        if (await git.isAncestor(heldSha, headSha)) {
          return { commits: await git.commits(heldSha, headSha), diff, history, baseIsAncestor: heldSha === baseSha };
        }
        const unheld = await git.unheld(heldSha, headSha);
        return { commits: history.filter(commit => unheld.has(commit.sha)), diff, history, baseIsAncestor: false };
      })();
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

  private async summary(pr: Pr, data: GitData, attribution: StepAttribution, checks: ReviewChecks, counts: PrSummary['counts']): Promise<PrSummary> {
    const steps = new Set(data.commits.map(commit => attribution.stepOf(commit.sha)).filter(step => step !== undefined));
    const title = pr.slice !== undefined ? await this.sliceTitleOf(pr.run.id, pr.nodes, pr.slice.key) : undefined;
    return {
      id: pr.id,
      repo: pr.binding.name,
      ...pr.slice !== undefined ? { slice: { index: pr.slice.index, key: pr.slice.key, id: pr.slice.id, ...title !== undefined ? { title } : {} } } : {},
      base: pr.baseBranch,
      baseSha: pr.baseSha,
      resolvedBase: pr.resolvedBase,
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

/**
 * The PR's diff as dyffle parses it, with an old path only on a renamed file: dyffle's
 * `parseUnifiedDiff` reads it from the `---` line of every file not added, while its indexer and
 * its diff view take an old path to mean a rename ("Renamed from <path>").
 */
function parseDiff(text: string): DiffFile[] {
  return parseUnifiedDiff(text).map(file => {
    if (file.status === 'renamed' || file.oldPath === undefined) {
      return file;
    }
    const { oldPath: _oldPath, ...rest } = file;
    return rest;
  });
}
