/**
 * @mechanic subject-sources
 * @responsibility Give the Review Buddy everything that differs between a PR and a step subject behind one port, so the buddy runs both the same way.
 * @hides A Strategy with two implementations. PrSubjectSource: the PR from pr-review in the turn's review mode (its diff, attribution and digest facts against the run's base, or against the parent's matching head with its relation: new, unchanged, carried, base mismatch), its head checkout as the working folder (the same in both modes), its dyffle comments (review-comments), and the fix locator over the PR's node attribution on its head (the same in both modes). StepSubjectSource: the node from step-review, its output folder as the working folder (no code checkout), its outputs in full, its prompt, instructions and context, its readers and their PRs, its output comments (step-output-review), and a locator that ties an output fix to the node; it ignores the mode. Hides which comment store and which change listener belong to which kind, and checking a message's context (a finding or file for a PR; an output, line or output comment for a step).
 * @interface sourceFor(run, subject, mode) → SubjectSource | undefined; SubjectSource { title, workFolder(), readRoots(), digestFacts(), commentsText(), checkContext(context), locator, onCommentsChanged(listener) → stop }. The subject key does not carry the mode.
 * @dependsOn review-subject, pr-review, review-comments, step-review, step-output-review, buddy-pipeline-context, review-fix-list, review-mode
 * @rejected `if (subject.kind === 'step')` inside review-buddy, BuddyPrompts and the routes: every later subject kind would touch them all, and the PR path would get harder to test alone.
 */
import { dirname } from 'node:path';
import { stepPathCodec } from '@limnos/engine';
import { subjectKey } from '../../contract/ui-api-contract.js';
import type { BuddyContext, OutputReview, PipelineChange, PrReview, ReviewFix, ReviewMode, ReviewSubject, SubjectRef, SuggestedPipeline } from '../../contract/ui-api-contract.js';
import type { StepOutputReview } from '../review/step-output-review.js';
import type { StepReview } from '../review/step-review.js';
import { BUDDY_SYSTEM_PROMPT, BuddyPrompts, PrDigest, STEP_BUDDY_SYSTEM_PROMPT, StepDigest } from './buddy-prompts.js';
import type { StepDigestOutput, SubjectDigest } from './buddy-prompts.js';
import type { CodeCheckouts } from './code-checkouts.js';
import { FixLocator, StepFixLocator } from './fix-list.js';
import type { FixStepLocator } from './fix-list.js';
import type { RunPipeline } from './run-pipeline.js';

/** The PR a buddy reviews, as it is named now: its id, repo and title (they change when the repo's first slice branch appears). */
export interface BuddyPrName {
  readonly id: string;
  readonly repo: string;
  readonly title: string;
}

/** One PR as the buddy needs it: how it is named now, its stable key and its repo's source folder. */
export interface BuddyPr extends BuddyPrName {
  /** What its log is stored under: stable for the whole run, while its id may change once. */
  readonly key: string;
  readonly repoDir: string;
}

/** A subject's comments as the buddy reads them: as text for the prompt ('' for none) and how many line comments. */
export interface BuddyComments {
  readonly text: string;
  readonly count: number;
  /** A step's whole output review (comments, overall, viewed), streamed in `comments` frames. */
  readonly review?: OutputReview;
}

/** Where a PR's review data and source repo come from (the review service and the engine). */
export interface BuddyPrSource {
  /** A PR's review in a mode (the whole feature by default); undefined for an unknown run or PR, or parent mode without a parent. */
  review(runId: string, pr: string, mode?: ReviewMode): Promise<PrReview | undefined>;
  /** A PR by its id (or its key); undefined for an unknown run or PR. */
  pr(runId: string, id: string): Promise<BuddyPr | undefined>;
  /** The PR ids of a run, in its order; undefined for an unknown run. */
  prs(runId: string): Promise<readonly string[] | undefined>;
  /** The user's dyffle comments on a PR (by its key). */
  comments(runId: string, key: string): BuddyComments;
  /** The run's pipeline as it ran (RunPipelines); without it the buddy knows only the subject. */
  readonly pipelines?: BuddyPipelines;
  /** Checks and applies pipeline fixes (SuggestedPipelines); without it (or the pipeline) a pipeline fix is refused. */
  readonly pipelineFixes?: BuddyPipelineFixes;
}

/** What the buddy does with pipeline fixes: check one, build the run's suggested pipeline, save one into the project. */
export interface BuddyPipelineFixes {
  /** Throws FixRejected with the reason when the change doesn't apply to the snapshot or breaks the pipeline. */
  check(run: RunPipeline, change: PipelineChange): Promise<void>;
  build(run: RunPipeline, fixes: readonly ReviewFix[]): Promise<SuggestedPipeline>;
  /** The project file written, relative to the project root; throws FixRejected. */
  saveToProject(run: RunPipeline, change: PipelineChange): Promise<string>;
}

/** Where the buddy reads its run's pipeline: the digest's facts, what it may read, a step's transcript. */
export interface BuddyPipelines {
  load(runId: string): Promise<RunPipeline | undefined>;
  readRoots(run: RunPipeline): string[];
  transcript(runId: string, step: string): Promise<string>;
}

/** Where a step's review data comes from: step-review, step-output-review and the run's repos. */
export interface BuddyStepSource {
  readonly steps: Pick<StepReview, 'node' | 'output'>;
  readonly reviews: Pick<StepOutputReview, 'read' | 'promptText'>;
  /** The run's repo folders (absolute), which a step's buddy may read; empty for an unknown run. */
  repos(runId: string): Promise<readonly string[]>;
}

/** How a subject is named now: the view's subject, and a PR's id, repo and title ('' and '' and the step's label for a step). */
export interface SubjectName {
  readonly subject: ReviewSubject;
  readonly pr: string;
  readonly repo: string;
  readonly title: string;
}

/**
 * Everything of one review subject the buddy needs (Strategy: a PR's or a step's). Made fresh for
 * each request by {@link SubjectSources.sourceFor}, so it names the subject as it is now.
 */
export interface SubjectSource {
  /** Its subject key: what its session and log are stored under (a PR's stable key, a step's `~steps/<path>`). */
  readonly key: string;
  readonly name: SubjectName;
  /** The buddy's system prompt for this kind of subject. */
  readonly systemPrompt: string;
  /** The facts its prompts frame; throws when the subject is gone from the run. */
  digest(run: RunPipeline | undefined): Promise<SubjectDigest>;
  /** The folder the agent works in, read only. */
  workFolder(): Promise<string>;
  /** What else it may read, read only; undefined for nothing besides the working folder. */
  readRoots(run: RunPipeline | undefined): Promise<readonly string[] | undefined>;
  /** The user's comments on the subject. */
  comments(): Promise<BuddyComments>;
  /** A message's context with only what applies to this kind of subject; undefined when nothing does. */
  checkContext(context: BuddyContext | undefined): BuddyContext | undefined;
  /** Finds the steps a fix of this subject concerns. */
  locator(run: RunPipeline | undefined): Promise<FixStepLocator>;
}

/**
 * A PR: its head checkout, its dyffle comments and its review as dyffle indexed it, in the turn's
 * mode. The locator always reads the whole feature's review: attribution is on the head (r5), so
 * a fix logged in parent mode ties to the same nodes as in whole mode.
 */
export class PrSubjectSource implements SubjectSource {
  public readonly systemPrompt = BUDDY_SYSTEM_PROMPT;
  private loaded: Promise<PrReview | undefined> | undefined;
  private wholeLoaded: Promise<PrReview | undefined> | undefined;

  constructor(
    private readonly runId: string,
    private readonly pr: BuddyPr,
    private readonly source: BuddyPrSource,
    private readonly checkouts: CodeCheckouts,
    private readonly prompts: BuddyPrompts,
    private readonly mode: ReviewMode = 'whole',
  ) {}

  public get key(): string {
    return this.pr.key;
  }

  public get name(): SubjectName {
    return { subject: { kind: 'pr', pr: this.pr.key, id: this.pr.id }, pr: this.pr.id, repo: this.pr.repo, title: this.pr.title };
  }

  public async digest(): Promise<SubjectDigest> {
    return new PrDigest(await this.present(), this.prompts);
  }

  public async workFolder(): Promise<string> {
    return this.checkouts.at(this.pr.repoDir, (await this.present()).summary.headSha);
  }

  public readRoots(run: RunPipeline | undefined): Promise<readonly string[] | undefined> {
    return Promise.resolve(run !== undefined && this.source.pipelines !== undefined ? this.source.pipelines.readRoots(run) : undefined);
  }

  public comments(): Promise<BuddyComments> {
    return Promise.resolve(this.source.comments(this.runId, this.pr.key));
  }

  public checkContext(context: BuddyContext | undefined): BuddyContext | undefined {
    return pick(context, ['file', 'symbol', 'comment', 'finding']);
  }

  public async locator(run: RunPipeline | undefined): Promise<FixStepLocator> {
    return new FixLocator(await this.whole(), run?.pipeline);
  }

  /** The review in the turn's mode; the whole feature when parent mode has nothing to compare with. */
  private review(): Promise<PrReview | undefined> {
    this.loaded ??= this.mode === 'parent'
      ? this.source.review(this.runId, this.pr.id, 'parent').then(review => review ?? this.whole())
      : this.whole();
    return this.loaded;
  }

  private whole(): Promise<PrReview | undefined> {
    this.wholeLoaded ??= this.source.review(this.runId, this.pr.id);
    return this.wholeLoaded;
  }

  private async present(): Promise<PrReview> {
    const review = await this.review();
    if (review === undefined) {
      throw new Error(`the review of ${this.pr.title} in run ${this.runId} is gone`);
    }
    return review;
  }
}

/** A step: its output folder, its outputs in full, how they were made, who reads them, and the user's output comments. */
export class StepSubjectSource implements SubjectSource {
  public readonly systemPrompt = STEP_BUDDY_SYSTEM_PROMPT;
  private readonly node: { readonly path: string; readonly label: string };

  constructor(
    private readonly runId: string,
    path: string,
    private readonly source: BuddyStepSource,
    private readonly pipelines: BuddyPipelines | undefined,
    private readonly prompts: BuddyPrompts,
  ) {
    this.node = { path, label: stepLabel(path) };
  }

  public get key(): string {
    return subjectKey({ kind: 'step', path: this.node.path });
  }

  public get name(): SubjectName {
    return { subject: { kind: 'step', ...this.node }, pr: '', repo: '', title: this.node.label };
  }

  public async digest(): Promise<SubjectDigest> {
    const step = await this.source.steps.node(this.runId, this.node.path);
    if (step === undefined) {
      throw new Error(`step ${this.node.label} of run ${this.runId} is gone`);
    }
    const outputs: StepDigestOutput[] = [];
    for (const output of step.outputs) {
      const text = (await this.source.steps.output(this.runId, this.node.path, output.name))?.text;
      outputs.push({ name: output.name, type: output.type, readers: output.readers, ...text !== undefined ? { text } : {} });
    }
    return new StepDigest(step, outputs, this.prompts);
  }

  /** The node's output folder; the run's snapshot folder for a node that wrote none. */
  public async workFolder(): Promise<string> {
    const run = await this.pipelines?.load(this.runId);
    const output = Object.values(run?.nodes.find(node => node.path === this.node.path)?.outputs ?? {})[0];
    if (output !== undefined) {
      return dirname(output);
    }
    if (run === undefined) {
      throw new Error(`the outputs of step ${this.node.label} in run ${this.runId} can't be read`);
    }
    return run.snapshotDir;
  }

  /** The run's pipeline folders and outputs, the node's context files and the run's repos. */
  public async readRoots(run: RunPipeline | undefined): Promise<readonly string[]> {
    const roots = new Set<string>(run !== undefined && this.pipelines !== undefined ? this.pipelines.readRoots(run) : []);
    for (const file of (await this.source.steps.node(this.runId, this.node.path))?.context ?? []) {
      roots.add(file.path);
    }
    for (const repo of await this.source.repos(this.runId)) {
      roots.add(repo);
    }
    return [...roots];
  }

  public async comments(): Promise<BuddyComments> {
    const review = await this.source.reviews.read(this.runId, this.node.path);
    return { text: await this.source.reviews.promptText(this.runId, this.node.path), count: review.comments.length, review };
  }

  public checkContext(context: BuddyContext | undefined): BuddyContext | undefined {
    return pick(context, ['output', 'line', 'comment', 'finding']);
  }

  public locator(run: RunPipeline | undefined): Promise<FixStepLocator> {
    return Promise.resolve(new StepFixLocator(this.node, run?.pipeline));
  }
}

/** The subjects of a run the buddy lists: its PRs in order, and the steps among the saved subjects. */
export interface RunSubjects {
  readonly prs: readonly SubjectRef[];
  /** Storage paths of the steps with a saved log. */
  readonly steps: readonly string[];
}

/** Factory: the source of a review subject, made fresh for each request. */
export class SubjectSources {
  private readonly prompts = new BuddyPrompts();

  constructor(private readonly ports: {
    readonly pr: BuddyPrSource;
    readonly checkouts: CodeCheckouts;
    /** Without it a step has no buddy (undefined, like an unknown subject). */
    readonly steps?: BuddyStepSource;
  }) {}

  /** The subject's source in a review mode (a step ignores it); undefined when the run has no such PR or step. */
  public async sourceFor(runId: string, subject: SubjectRef, mode: ReviewMode = 'whole'): Promise<SubjectSource | undefined> {
    if (subject.kind === 'pr') {
      const pr = await this.ports.pr.pr(runId, subject.pr);
      return pr === undefined ? undefined : new PrSubjectSource(runId, pr, this.ports.pr, this.ports.checkouts, this.prompts, mode);
    }
    const steps = this.ports.steps;
    if (steps === undefined || await steps.steps.node(runId, subject.path) === undefined) {
      return undefined;
    }
    return new StepSubjectSource(runId, subject.path, steps, this.ports.pr.pipelines, this.prompts);
  }

  /** The run's PRs, and the steps among `saved` (the subjects with a saved log); undefined for an unknown run. */
  public async runSubjects(runId: string, saved: readonly SubjectRef[]): Promise<RunSubjects | undefined> {
    const ids = await this.ports.pr.prs(runId);
    if (ids === undefined) {
      return undefined;
    }
    return {
      prs: ids.map(pr => ({ kind: 'pr', pr })),
      steps: saved.flatMap(subject => (subject.kind === 'step' ? [subject.path] : [])),
    };
  }

  /** A step's user form (`build:02/implement`), for its section of the run's fixes. */
  public stepLabel(path: string): string {
    return stepLabel(path);
  }

  /** Closes the PR checkouts (they stay on disk, so the next start resumes in them). */
  public close(): Promise<void> {
    return this.ports.checkouts.close();
  }
}

/** A step's user form (`build:02/implement`) from its storage path; the path itself when it doesn't parse. */
function stepLabel(path: string): string {
  const parsed = stepPathCodec.parseStorage(path);
  return parsed.ok ? stepPathCodec.format(parsed.value, 'user') : path;
}

/** The context with only `keys`; undefined when none is set. */
function pick(context: BuddyContext | undefined, keys: readonly (keyof BuddyContext)[]): BuddyContext | undefined {
  if (context === undefined) {
    return undefined;
  }
  const kept = Object.fromEntries(keys.flatMap(key => (context[key] !== undefined ? [[key, context[key]]] : []))) as BuddyContext;
  return Object.keys(kept).length > 0 ? kept : undefined;
}
