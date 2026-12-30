/**
 * @mechanic engine-api
 * @responsibility Be the engine's whole public surface: one facade object plus the exported types.
 * @hides A Facade and composition root (Factory: `createEngine(config)`). Hides every internal class and how they're wired; nothing else is exported from the package except step-path-codec and the entity types.
 * @interface createEngine(engine-config) → Engine { loadPipeline(path) → pipeline | validation-error[]; startRun(run-request) → RunHandle | validation-error[] (its `to`, `pauseAfter` and `bases` checked before the run is created); listBranches(repo path) → repo-branches | validation-error[] (the branches a git input could start from, asked of input-binder; the UI and the CLI never run git themselves); rerun(rerun request, with its pipeline (current files, the parent's snapshot, another file or a folder laid out like a snapshot), its mode (reforge, or patch: each node from the point starts from its parent result), extra context and optional `pauseAfter`) → RunHandle | validation-error[]; planRerun(rerun request) → rerun-preview-result | the same validation-error[]; listRuns(filter) → summaries (with the pending pause request); getRun(id) → run + step-runs + the pending pause request; getStep(id, step-path) → step-run; getNodes(id, step-path) → the step-runs at or under it; readOutput(id, step-path, name); readExtraContext(id) → its entries with their text; readTranscript(id, step-path); readLog(id, step-path, stdout | stderr) → a command's log; readContext(id, step-path) → the files the engine wrote into the node's context folder as label + path + text; nodeFiles(id, step-path) → where the node's outputs, transcript, logs and context files are, unread (so a client can check sizes first); listPipelines() → the project's pipeline files (`pipelines/*.yaml`), each loaded (pipeline or validation-error[]); getRunPipeline(id) → the pipeline of a run's snapshot, loaded; outputReaders(id) → for each output of the run's snapshot, the later steps that read it (by context source or template variable); loadPipelineFolder(dir) → the pipeline of a folder laid out like a snapshot, loaded; getRefs(id, repo?); subscribe(listener, filter); recoverOrphanedRuns({ quietMs? }) → the runs it ended (never a paused one); pauseRun(id) → the run | validation-error[] (a plain request; it replaces a pending target); cancelPause(id) → the run | validation-error[] (withdraws a plain or targeted request), both reaching the run's process wherever it executes; resumeRun(id) → RunHandle | validation-error[] (a paused run, continued in place; two resumes never both run it); cancelRun(id) → the run | validation-error[] (a paused run, ended as cancelled) }. RunHandle { runId, subscribe(listener) (replays the run's events published before it subscribed), cancel(), done → run }. Request errors come back as validation errors before a run is created.
 * @dependsOn run-pause, pipeline-loader, pipeline-validator, template-engine, input-binder, pipeline-runner, rerun-planner, step-runner, stack-runner, run-workspace, run-store, event-bus, event-journal, git-client, step-executor, agent-step-executor, command-step-executor, context-resolver, output-collector, fingerprinter, step-path-codec, engine-config, pipeline, run, step-run, refs, engine-event, validation-error, run-request, step-path, repo-binding, rerun-plan, extra-context, rerun-preview, rerun-preview-result, orphan-recovery, run-claim, pause-target, pause-request, output-readers, step-warnings, repo-branches
 * @rejected Exporting the classes for clients to compose: every client then depends on internals and can't survive a refactor.
 * @invariant Returns plain data or handles, never formatted text.
 * @invariant In-process only in v1; a server can wrap it later without changing it.
 */
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { NodeFileSystem, NodeProcessTable } from '../config/engine-config.js';
import type { EngineConfig } from '../config/engine-config.js';
import { ContextResolver } from '../context/context-resolver.js';
import type { EngineEvent, LogStream } from '../events/engine-event.js';
import { EventBus } from '../events/event-bus.js';
import type { EventFilter, EventListener, EventSource } from '../events/event-bus.js';
import { EventJournal } from '../events/event-journal.js';
import { AgentStepExecutor } from '../execution/agent-step-executor.js';
import { CommandStepExecutor } from '../execution/command-step-executor.js';
import { CancelRequest, ExecutorRegistry } from '../execution/step-executor.js';
import { Fingerprinter } from '../fingerprint/fingerprinter.js';
import { StepWarnings } from '../warnings/step-warnings.js';
import { gitCli, type GitClientFactory } from '../git/git-client.js';
import { InputBinder } from '../inputs/input-binder.js';
import type { RepoBranches } from '../inputs/repo-branches.js';
import { PipelineLoader } from '../loader/pipeline-loader.js';
import { OutputCollector } from '../output/output-collector.js';
import { OutputReaderIndex } from '../pipeline/output-readers.js';
import type { OutputReaders } from '../pipeline/output-readers.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { Refs, RepoRefs } from '../run/refs.js';
import { RerunPlanner } from '../rerun/rerun-planner.js';
import { RerunPreviewer } from '../rerun/rerun-preview.js';
import type { CheckedRerun, ScratchRunnerFactory } from '../rerun/rerun-preview.js';
import type { RerunPreview } from '../rerun/rerun-preview-result.js';
import type { BoundInput } from '../store/run-store.js';
import type { ExtraContextItem } from '../run/extra-context.js';
import type { RerunRequest, RunRequest } from '../run/run-request.js';
import type { Run, RunDetails, RunSummary } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import { OrphanRecovery } from '../runner/orphan-recovery.js';
import { RunClaims } from '../runner/run-claim.js';
import type { RecoveredRun, RecoverOptions } from '../runner/orphan-recovery.js';
import { PipelineRunner } from '../runner/pipeline-runner.js';
import type { PreparedRun } from '../runner/pipeline-runner.js';
import { PauseSignals } from '../runner/pause-signal.js';
import { pauseTarget } from '../runner/pause-target.js';
import { StackRunner } from '../runner/stack-runner.js';
import { StepRunner } from '../runner/step-runner.js';
import { RunStore, SNAPSHOT_PIPELINE_FILE } from '../store/run-store.js';
import type { ContextFile, NodeFiles, RunFilter, TranscriptEntry } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { StepPath } from '../step-path/step-path.js';
import { TemplateEngine } from '../template/template-engine.js';
import { PipelineValidator } from '../validator/pipeline-validator.js';
import { defaultRules } from '../validator/rules/default-rules.js';
import type { Checked, ValidationError } from '../validation/validation-error.js';
import { RunWorkspaceFactory } from '../workspace/run-workspace.js';

/** The result of loading a pipeline: a valid pipeline, or every error found. */
export type LoadResult =
  | { readonly ok: true; readonly pipeline: Pipeline }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

/** The result of starting a run: a handle on the running run, or every request error. */
export type StartResult =
  | { readonly ok: true; readonly handle: RunHandle }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

/** The branches a repository offers as a base, or why the path can't be listed (not a git repository). */
export type BranchesResult =
  | { readonly ok: true; readonly branches: RepoBranches }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

/** The result of previewing a rerun: what it would do, or every request error `rerun` would return. */
export type PreviewResult =
  | { readonly ok: true; readonly preview: RerunPreview }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

/** The result of asking a run to pause or withdrawing that: the run as it stands, or why not. */
export type PauseResult =
  | { readonly ok: true; readonly run: Run }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

/** A pipeline file of the project (`pipelines/*.yaml`), loaded: its path relative to the project root and the load result. */
export type PipelineFile = { readonly path: string } & LoadResult;

/** The folder of the project's pipelines, relative to the project root. */
const PIPELINES_DIR = 'pipelines';

/** A live run. */
export interface RunHandle {
  readonly runId: string;
  /** Receives every event of the run, including those published before subscribing. */
  subscribe(listener: EventListener): () => void;
  /**
   * Stops the run: the current step is stopped (agent session aborted, command killed) and fails
   * as cancelled, later steps are skipped, and the run ends `failed` with the error
   * `the run was cancelled`. `done` still resolves. A command gets a grace period between SIGTERM
   * and SIGKILL; `force` (for example a second Ctrl-C) kills it at once. Calling it again without
   * `force` does nothing.
   */
  cancel(options?: { readonly force?: boolean }): void;
  /** Resolves to the final run, succeeded or failed. */
  readonly done: Promise<Run>;
}

/** The engine's public surface. */
export interface Engine {
  /** Loads and validates a pipeline file (resolved against the project root). Never throws for a bad pipeline. */
  loadPipeline(path: string): Promise<LoadResult>;
  /** Checks the request, creates the run and starts it. */
  startRun(request: RunRequest): Promise<StartResult>;
  /**
   * The branches the repository at `path` (relative to the project root, or absolute; a subfolder
   * gives its top level) offers as a base for a git input, or the not-a-repo error on `path`.
   */
  listBranches(path: string): Promise<BranchesResult>;
  /**
   * Starts a rerun: a new run that reuses its parent up to `from` and runs again from there, on
   * the parent's repos. Structural problems come back as errors before anything is created; a
   * reused step that changed since the parent only warns (a `Warning` event and `run.warnings`).
   * `mode` is `reforge` (patch is not available yet); `extraContext` adds texts and files for the
   * agent steps that run again, after the parent's (inherited) entries.
   */
  rerun(request: RerunRequest): Promise<StartResult>;
  /**
   * What `rerun(request)` would do, without creating a run: per node its action (reuse, run, skip)
   * and the warning of each reused node that changed, the branch tips restored per repo and the
   * extra context. The warnings are exactly the ones the rerun gives: the reuse phase is walked by
   * the real runner in a scratch folder with detached worktrees, removed afterwards. Nothing is
   * left in the runs folder or in the repos. Request errors are the ones `rerun` returns.
   */
  planRerun(request: RerunRequest): Promise<PreviewResult>;
  /** Run summaries, newest first. */
  listRuns(filter?: RunFilter): Promise<RunSummary[]>;
  /** A run and the state of every node, or undefined if there is no such run. */
  getRun(runId: string): Promise<RunDetails | undefined>;
  /** The state of one node, named by a user step-path (`build:02/implement`), or undefined. */
  getStep(runId: string, step: StepPath): Promise<StepRun | undefined>;
  /**
   * Every node at or under a user step-path, in run order: a stack and its sub-nodes, one slice's
   * sub-nodes (`build:02`), or a single node. Empty when nothing matches.
   */
  getNodes(runId: string, step: StepPath): Promise<StepRun[]>;
  /** The contents of a node's output, or undefined. */
  readOutput(runId: string, step: StepPath, name: string): Promise<string | undefined>;
  /** A node's transcript (a command's stdout/stderr as log entries), or undefined. */
  readTranscript(runId: string, step: StepPath): Promise<TranscriptEntry[] | undefined>;
  /** A run's extra context, inherited entries first, each with its text; undefined if there is no such run. */
  readExtraContext(runId: string): Promise<ExtraContextItem[] | undefined>;
  /** A command node's `stdout` or `stderr` log, or undefined when it has none (or there is no such node). */
  readLog(runId: string, step: StepPath, stream: LogStream): Promise<string | undefined>;
  /**
   * The files the engine wrote into a node's context folder (text inputs, the current slice), each
   * with its label, path and text; undefined if there is no such node. Context that points at
   * existing files (outputs, repo files, `file:` sources) is not among them.
   */
  readContext(runId: string, step: StepPath): Promise<ContextFile[] | undefined>;
  /**
   * Where a node's files are on disk, without reading them: its outputs by name, its transcript,
   * its logs and its context files with their labels; undefined if there is no such node. Lets a
   * client check a file's size before it reads it.
   */
  nodeFiles(runId: string, step: StepPath): Promise<NodeFiles | undefined>;
  /**
   * Loads and validates the pipeline of a folder laid out like a run's snapshot: its
   * `pipeline.yaml`, with instructions and `file:` context resolved inside the folder. `dir` is
   * absolute or relative to the project root. Never throws for a bad pipeline.
   */
  loadPipelineFolder(dir: string): Promise<LoadResult>;
  /** Every pipeline file in the project's `pipelines/` folder, sorted by path, each loaded and validated. */
  listPipelines(): Promise<PipelineFile[]>;
  /** The pipeline of a run as its snapshot holds it, loaded; undefined if there is no such run. */
  getRunPipeline(runId: string): Promise<LoadResult | undefined>;
  /**
   * Every output of a run's snapshot pipeline (declared ones, plus `summary` of each agent step),
   * with the later steps that read it, in run order: by a context source, a template variable or
   * a stack's `foreach`. Undefined if there is no such run or its snapshot doesn't load.
   */
  outputReaders(runId: string): Promise<OutputReaders[] | undefined>;
  /** Branch state of every repo of a run, or of one repo. */
  getRefs(runId: string): Promise<Refs | undefined>;
  getRefs(runId: string, repo: string): Promise<RepoRefs | undefined>;
  /** Events of every run (or one run) this engine executes. */
  subscribe(listener: EventListener, filter?: EventFilter): () => void;
  /**
   * Ends the runs that say `running` but whose process is gone (killed mid-run), as a cancel
   * would: the running nodes fail with `the run's process ended before it finished`, the pending
   * ones are skipped, the run fails, and `events.jsonl` gets their `StepFailed` and `RunFailed`.
   * A run is orphaned when its recorded owner ran on this host and that pid no longer exists; a
   * run without an owner (written before owners were recorded) when it has written nothing for
   * `quietMs` (an hour by default). Runs of this process, of a live process (a `limnos run` in a
   * terminal) or of another host are never touched. Returns the runs it ended.
   */
  recoverOrphanedRuns(options?: RecoverOptions): Promise<RecoveredRun[]>;
  /**
   * Asks a running run to pause: the node that runs now finishes (its commit and outputs
   * included), and the run stops before the next node that would execute, inside a stack before
   * its next sub-step. The run then has status `paused` with `pausedBefore`, its remaining nodes
   * stay `pending`, and its handle's `done` resolves to it. The request is a file in the run
   * folder, so it reaches a run executed by another process too (`limnos run` in a terminal); the
   * executing process publishes `PauseRequested`. A run with nothing left to execute just
   * finishes. Asking twice is fine; a target chosen at launch (`pauseAfter`) is replaced by this
   * plain request. Errors for an unknown run or one that isn't running.
   */
  pauseRun(runId: string): Promise<PauseResult>;
  /** Withdraws a pause request, plain or a target chosen at launch, that the run hasn't acted on yet (`PauseCancelled`); nothing when there is none. */
  cancelPause(runId: string): Promise<PauseResult>;
  /**
   * Continues a paused run in place: the same id, worktrees and branches, from its next pending
   * node, with its own pipeline snapshot; the nodes that finished are kept. Works from any process
   * (the run's state is all on disk); the run's owner becomes this process. A patch rerun still
   * patches. Errors for an unknown run, one that isn't paused, or a snapshot that doesn't load.
   */
  resumeRun(runId: string): Promise<StartResult>;
  /**
   * Ends a paused run the way a cancel ends a run: its pending nodes are skipped and it fails with
   * `the run was cancelled`. Works from any process. Errors for an unknown run, or one that isn't
   * paused (a running run is cancelled through its handle). A resume and a cancel of the same run
   * never both act: the loser gets `invalid-run-state`.
   */
  cancelRun(runId: string): Promise<PauseResult>;
}

/**
 * Buffers a run's events from before the client subscribes, then streams the rest. Exported for
 * its unit test only; the package index doesn't re-export it.
 */
export class LiveRunHandle implements RunHandle {
  private readonly seen: EngineEvent[] = [];
  private readonly listeners = new Set<EventListener>();
  private readonly abort = new AbortController();
  public readonly done: Promise<Run>;

  /** Subscribes to the run's events first, then starts `execute`, so no event is missed. */
  constructor(public readonly runId: string, events: EventSource, execute: (signal: AbortSignal) => Promise<Run>) {
    const stop = events.subscribe(event => {
      this.seen.push(event);
      for (const listener of [...this.listeners]) {
        listener(event);
      }
    }, { runId });
    this.done = execute(this.abort.signal).finally(stop);
  }

  public cancel(options: { readonly force?: boolean } = {}): void {
    if (!this.abort.signal.aborted) {
      this.abort.abort(new CancelRequest());
    }
    const reason: unknown = this.abort.signal.reason;
    if (options.force === true && reason instanceof CancelRequest) {
      reason.force();
    }
  }

  public subscribe(listener: EventListener): () => void {
    for (const event of this.seen) {
      listener(event);
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

class LimnosEngine implements Engine {
  private readonly previewer: RerunPreviewer;

  constructor(
    private readonly loader: PipelineLoader,
    private readonly binder: InputBinder,
    private readonly runner: PipelineRunner,
    private readonly planner: RerunPlanner,
    private readonly store: RunStore,
    private readonly bus: EventBus,
    scratch: ScratchRunnerFactory,
    git: GitClientFactory,
    private readonly projectRoot: string,
    private readonly orphans: OrphanRecovery,
    private readonly claims: RunClaims,
    private readonly readers: OutputReaderIndex,
  ) {
    this.previewer = new RerunPreviewer(request => this.checkRerun(request), scratch, git);
  }

  public recoverOrphanedRuns(options?: RecoverOptions): Promise<RecoveredRun[]> {
    return this.orphans.recover(options);
  }

  public async pauseRun(runId: string): Promise<PauseResult> {
    const run = await this.running(runId, 'paused');
    if (!run.ok) {
      return run;
    }
    // A plain request; it replaces a target chosen at launch (r26: the same request, the same pause).
    const pending = await this.store.readPauseRequest(runId);
    if (pending === undefined || pending.after !== undefined) {
      await this.store.writePauseRequest(runId, { requestedAt: new Date().toISOString() });
    }
    await this.runner.nudge(runId);
    return run;
  }

  public async cancelPause(runId: string): Promise<PauseResult> {
    const run = await this.running(runId, 'unpaused');
    if (!run.ok) {
      return run;
    }
    await this.store.removePauseRequest(runId);
    await this.runner.nudge(runId);
    return run;
  }

  /** The run, if it is running; else why it can't be `what`. */
  private async running(runId: string, what: string): Promise<PauseResult> {
    const run = await this.readRunSafely(runId);
    if (!run.ok) {
      return run;
    }
    if (run.run.status !== 'running') {
      return { ok: false, errors: [{ code: 'invalid-run-state', path: 'runId', message: `run ${runId} is ${run.run.status}; only a running run can be ${what}` }] };
    }
    return run;
  }

  private async readRunSafely(runId: string): Promise<PauseResult> {
    let run: Run | undefined;
    try {
      run = await this.store.readRun(runId);
    } catch (error) {
      return { ok: false, errors: [{ code: 'unknown-run', path: 'runId', message: error instanceof Error ? error.message : String(error) }] };
    }
    return run === undefined ? { ok: false, errors: [{ code: 'unknown-run', path: 'runId', message: `there is no run \`${runId}\`` }] } : { ok: true, run };
  }

  public async resumeRun(runId: string): Promise<StartResult> {
    // Claimed before the first await: of two resumes (or a resume and a cancel), one acts.
    const claim = await this.claims.take(runId);
    if (typeof claim === 'string') {
      return claimRefused(runId, claim);
    }
    try {
      const read = await this.readRunSafely(runId);
      if (!read.ok) {
        return read;
      }
      const run = read.run;
      if (run.status !== 'paused' || this.runner.executes(runId)) {
        return { ok: false, errors: [{ code: 'invalid-run-state', path: 'runId', message: `run ${runId} is ${run.status}; only a paused run can be resumed` }] };
      }
      const loaded = await this.loadPipelineFolder(this.store.snapshotDir(runId));
      if (!loaded.ok) {
        return loaded;
      }
      const refs = await this.store.readRefs(runId);
      if (refs === undefined) {
        return { ok: false, errors: [{ code: 'run-setup-failed', path: 'runId', message: `run ${runId} has no refs.json to resume from` }] };
      }
      // A request that outlived the pause would pause the run again before its first node.
      await this.store.removePauseRequest(runId);
      const steps = await this.store.readStepRuns(runId);
      const activity = await this.store.lastActivity(runId);
      this.bus.continueAfter(runId, activity?.seq ?? 0);
      return await this.begin(async () => {
        const treatments = await this.planner.resumeTreatments(run, steps);
        return this.runner.resume(loaded.pipeline, run, { nodes: new Map(steps.map(step => [step.path, step])), refs, ...treatments !== undefined ? { treatments } : {} });
      }, 'resume');
    } finally {
      await claim.release();
    }
  }

  public async cancelRun(runId: string): Promise<PauseResult> {
    const claim = await this.claims.take(runId);
    if (typeof claim === 'string') {
      return claimRefused(runId, claim);
    }
    try {
      const read = await this.readRunSafely(runId);
      if (!read.ok) {
        return read;
      }
      if (read.run.status !== 'paused' || this.runner.executes(runId)) {
        return { ok: false, errors: [{ code: 'invalid-run-state', path: 'runId', message: `run ${runId} is ${read.run.status}; only a paused run can be cancelled here (a running run is cancelled where it runs: Ctrl-C, or the UI that started it)` }] };
      }
      const activity = await this.store.lastActivity(runId);
      this.bus.continueAfter(runId, activity?.seq ?? 0);
      return { ok: true, run: await this.runner.cancelPaused(read.run) };
    } finally {
      await claim.release();
    }
  }

  public async loadPipeline(path: string): Promise<LoadResult> {
    const result = await this.loader.load(path);
    return result.ok ? { ok: true, pipeline: result.value } : { ok: false, errors: result.errors };
  }

  public async startRun(request: RunRequest): Promise<StartResult> {
    let pipeline: Pipeline;
    if (typeof request.pipeline === 'string') {
      const loaded = await this.loadPipeline(request.pipeline);
      if (!loaded.ok) {
        return loaded;
      }
      pipeline = loaded.pipeline;
    } else {
      pipeline = request.pipeline;
    }
    const errors: ValidationError[] = [];
    if (request.to !== undefined && !pipeline.steps.some(step => step.id === request.to)) {
      errors.push({ code: 'unknown-step', path: 'to', message: `\`${request.to}\` is not a top-level step of ${pipeline.name}` });
    }
    const target = request.pauseAfter !== undefined ? pauseTarget.check(request.pauseAfter, pipeline, request.to !== undefined ? { to: request.to } : {}) : undefined;
    if (target?.ok === false) {
      errors.push(...target.errors);
    }
    const bound = await this.binder.bind(pipeline, request);
    if (!bound.ok) {
      errors.push(...bound.errors);
    }
    if (!bound.ok || errors.length > 0) {
      return { ok: false, errors };
    }
    const pauseAfter = target?.ok === true ? target.value : undefined;
    return this.begin(() => this.runner.create(pipeline, bound.value, { ...request.to !== undefined ? { to: request.to } : {}, ...pauseAfter !== undefined ? { pauseAfter } : {} }));
  }

  public async listBranches(path: string): Promise<BranchesResult> {
    const listed = await this.binder.branches(path);
    return listed.ok ? { ok: true, branches: listed.value } : listed;
  }

  public async rerun(request: RerunRequest): Promise<StartResult> {
    const checked = await this.checkRerun(request);
    if (!checked.ok) {
      return checked;
    }
    const { pipeline, bound, to, rerun } = checked.value;
    const pauseAfter = rerun.plan.pauseAfter;
    return this.begin(() => this.runner.create(pipeline, bound, { ...to !== undefined ? { to } : {}, ...pauseAfter !== undefined ? { pauseAfter } : {}, rerun }));
  }

  public async planRerun(request: RerunRequest): Promise<PreviewResult> {
    try {
      const previewed = await this.previewer.preview(request);
      return previewed.ok ? { ok: true, preview: previewed.value } : previewed;
    } catch (error) {
      return { ok: false, errors: [{ code: 'run-setup-failed', path: '', message: `could not preview the rerun: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }

  /** Plans and binds a rerun: every request check, shared by `rerun` and `planRerun` so both fail alike. */
  private async checkRerun(request: RerunRequest): Promise<Checked<CheckedRerun>> {
    const planned = await this.planner.plan(request);
    if (!planned.ok) {
      return planned;
    }
    const { plan, pipeline, pipelineRoot, pipelineFile, inputs, origins } = planned.value;
    // The parent's recorded base SHAs stand in for the bases, so a rerun never resolves a base name
    // again (the branch may have moved or be gone); the bound repos are replaced by the parent's anyway.
    const bound = await this.binder.bind(pipeline, {
      inputs,
      repos: Object.fromEntries(plan.repos.map(repo => [repo.name, repo.path])),
      bases: Object.fromEntries(plan.repos.filter(repo => pipeline.inputs[repo.name]?.type === 'git').map(repo => [repo.name, repo.baseSha])),
    });
    if (!bound.ok) {
      return bound;
    }
    // The parent's repos as they were (base commits included), and its file inputs with their original source.
    const carried = Object.fromEntries(Object.entries(bound.value.inputs).map(([name, input]): [string, BoundInput] => {
      const origin = origins[name];
      return [name, input.type === 'file' && origin !== undefined ? { ...input, origin } : input];
    }));
    return {
      ok: true,
      value: { pipeline, bound: { inputs: carried, repos: plan.repos }, ...request.to !== undefined ? { to: request.to } : {}, rerun: { plan, pipelineRoot, pipelineFile } },
    };
  }

  /** Creates the run and starts it; a creation failure (the runner removed the folder) comes back as an error. */
  private async begin(create: () => Promise<PreparedRun>, what: 'create' | 'resume' = 'create'): Promise<StartResult> {
    let prepared: PreparedRun;
    try {
      prepared = await create();
    } catch (error) {
      return { ok: false, errors: [{ code: 'run-setup-failed', path: '', message: `could not ${what} the run: ${error instanceof Error ? error.message : String(error)}` }] };
    }
    return { ok: true, handle: new LiveRunHandle(prepared.runId, this.bus, signal => prepared.execute(signal)) };
  }

  public listRuns(filter?: RunFilter): Promise<RunSummary[]> {
    return this.store.listRuns(filter);
  }

  public async getRun(runId: string): Promise<RunDetails | undefined> {
    const run = await this.store.readRun(runId);
    if (run === undefined) {
      return undefined;
    }
    const pauseRequest = run.status === 'running' ? await this.store.readPauseRequest(runId) : undefined;
    return { run, steps: await this.store.readStepRuns(runId), ...pauseRequest !== undefined ? { pauseRequest } : {} };
  }

  public getStep(runId: string, step: StepPath): Promise<StepRun | undefined> {
    return this.findNode(runId, step);
  }

  public async getNodes(runId: string, step: StepPath): Promise<StepRun[]> {
    const nodes = await this.store.readStepRuns(runId);
    return nodes.filter(node => matches(node, step, 'under'));
  }

  public async readOutput(runId: string, step: StepPath, name: string): Promise<string | undefined> {
    const node = await this.findNode(runId, step);
    return node === undefined ? undefined : this.store.readNodeOutput(runId, node, name);
  }

  public async readTranscript(runId: string, step: StepPath): Promise<TranscriptEntry[] | undefined> {
    const node = await this.findNode(runId, step);
    return node === undefined ? undefined : this.store.readTranscript(runId, node.path);
  }

  public readExtraContext(runId: string): Promise<ExtraContextItem[] | undefined> {
    return this.store.readExtraContext(runId);
  }

  public async readLog(runId: string, step: StepPath, stream: LogStream): Promise<string | undefined> {
    const node = await this.findNode(runId, step);
    return node === undefined ? undefined : this.store.readLog(runId, node.path, stream);
  }

  public async readContext(runId: string, step: StepPath): Promise<ContextFile[] | undefined> {
    const node = await this.findNode(runId, step);
    return node === undefined ? undefined : this.store.readContext(runId, node.path);
  }

  public async nodeFiles(runId: string, step: StepPath): Promise<NodeFiles | undefined> {
    const node = await this.findNode(runId, step);
    return node === undefined ? undefined : this.store.nodeFiles(runId, node);
  }

  public async listPipelines(): Promise<PipelineFile[]> {
    let names: string[];
    try {
      names = await readdir(join(this.projectRoot, PIPELINES_DIR));
    } catch {
      return [];
    }
    const files: PipelineFile[] = [];
    for (const name of names.filter(file => /\.ya?ml$/.test(file)).sort()) {
      const path = `${PIPELINES_DIR}/${name}`;
      files.push({ path, ...await this.loadPipeline(path) });
    }
    return files;
  }

  public async getRunPipeline(runId: string): Promise<LoadResult | undefined> {
    if (await this.store.readRun(runId) === undefined) {
      return undefined;
    }
    return this.loadPipelineFolder(this.store.snapshotDir(runId));
  }

  public async outputReaders(runId: string): Promise<OutputReaders[] | undefined> {
    const loaded = await this.getRunPipeline(runId);
    return loaded?.ok === true ? this.readers.readersOf(loaded.pipeline) : undefined;
  }

  public async loadPipelineFolder(dir: string): Promise<LoadResult> {
    const result = await this.loader.load(SNAPSHOT_PIPELINE_FILE, resolve(this.projectRoot, dir));
    return result.ok ? { ok: true, pipeline: result.value } : { ok: false, errors: result.errors };
  }

  public getRefs(runId: string): Promise<Refs | undefined>;
  public getRefs(runId: string, repo: string): Promise<RepoRefs | undefined>;
  public async getRefs(runId: string, repo?: string): Promise<Refs | RepoRefs | undefined> {
    const refs = await this.store.readRefs(runId);
    return repo === undefined ? refs : refs?.[repo];
  }

  public subscribe(listener: EventListener, filter?: EventFilter): () => void {
    return this.bus.subscribe(listener, filter);
  }

  /** The node a user step-path names: a top-level step, or a slice's sub-step matched by index or id. */
  private async findNode(runId: string, step: StepPath): Promise<StepRun | undefined> {
    const nodes = await this.store.readStepRuns(runId);
    return nodes.find(node => matches(node, step, 'exact'));
  }
}

/** Whether a node is the one a user step-path names, or (`under`) sits at or below it. */
function matches(node: StepRun, step: StepPath, mode: 'exact' | 'under'): boolean {
  const parsed = stepPathCodec.parseStorage(node.path);
  if (!parsed.ok || parsed.value.step !== step.step) {
    return false;
  }
  const { slice, subStep } = parsed.value;
  const wanted = step.slice;
  if (wanted === undefined) {
    return mode === 'under' || (slice === undefined && subStep === undefined);
  }
  if (slice === undefined || !('index' in wanted ? wanted.index === slice.index : wanted.id === slice.id)) {
    return false;
  }
  return step.subStep === undefined ? mode === 'under' || subStep === undefined : step.subStep === subStep;
}

/** Builds an engine: the only place that wires concrete classes (rule r10). */
/** Why a paused run's claim wasn't taken: there is no such run, or someone else is taking it up. */
function claimRefused(runId: string, refusal: 'held' | 'no-run'): { readonly ok: false; readonly errors: ValidationError[] } {
  return refusal === 'no-run'
    ? { ok: false, errors: [{ code: 'unknown-run', path: 'runId', message: `there is no run \`${runId}\`` }] }
    : { ok: false, errors: [{ code: 'invalid-run-state', path: 'runId', message: `run ${runId} is being taken up by someone else (a resume or a cancel)` }] };
}

export function createEngine(config: EngineConfig): Engine {
  const overrides = config.overrides ?? {};
  const fileSystem = overrides.fileSystem ?? new NodeFileSystem();
  const git = overrides.git ?? gitCli;
  const now = overrides.now ?? (() => new Date());
  const processes = overrides.processes ?? new NodeProcessTable();
  const templates = new TemplateEngine();
  const validator = new PipelineValidator(defaultRules(fileSystem, templates));
  const loader = new PipelineLoader(fileSystem, validator, config.projectRoot);

  const bus = new EventBus(now);
  const store = new RunStore(config.runsDir, now);
  const executors = new ExecutorRegistry({ agent: new AgentStepExecutor(), command: new CommandStepExecutor(), ...overrides.executors });
  /** The one wiring of a pipeline runner, for real runs and for a preview's scratch runs alike. */
  const runnerOver = (runs: RunStore, events: EventBus, workspaces: RunWorkspaceFactory, pauses?: PauseSignals): PipelineRunner => {
    const steps = new StepRunner(executors, new ContextResolver(runs), templates, new OutputCollector(runs), new Fingerprinter(templates), runs, events, now, new StepWarnings());
    return new PipelineRunner(runs, events, new EventJournal(events, runs), workspaces, steps, new StackRunner(steps, runs, events, now), config.projectRoot, now, processes.self, pauses);
  };
  const runner = runnerOver(store, bus, new RunWorkspaceFactory(git, bus), new PauseSignals(store, bus));
  // A preview's own store, bus and workspaces: its events never reach the engine's subscribers.
  const scratch: ScratchRunnerFactory = async () => {
    const scratchStore = await store.scratch();
    const events = new EventBus(now);
    const workspaces = new RunWorkspaceFactory(git, events, 'scratch');
    return {
      runner: runnerOver(scratchStore.store, events, workspaces),
      store: scratchStore.store,
      events,
      dispose: async () => {
        await workspaces.dispose();
        await scratchStore.dispose();
      },
    };
  };
  return new LimnosEngine(loader, new InputBinder(fileSystem, git, config.projectRoot), runner, new RerunPlanner(store, loader, config.projectRoot, fileSystem), store, bus, scratch, git, config.projectRoot, new OrphanRecovery(store, new EventJournal(bus, store), processes, now), new RunClaims(store, processes, now), new OutputReaderIndex(templates));
}
