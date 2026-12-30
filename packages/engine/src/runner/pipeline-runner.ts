/**
 * @mechanic pipeline-runner
 * @responsibility Own a run from creation to its final status: walk the steps in order, stop on failure, stop after `to`, stop when cancelled, pause between nodes when asked and resume in place, and skip reused nodes.
 * @hides A service. Hides run creation (the run's slug asked of run-id from the pipeline's inputs and the bound inputs, so a rerun is named after its own scoping doc, overridden or inherited; store, snapshot, workspace, journal, the owner process it records in `run.json`), dispatching each top-level step to step-runner or stack-runner, applying a rerun plan (record parent, from, mode and extra context, snapshot from the right root, restore branches, reuse the nodes before the point and collect their warnings, pass each later node its treatment and previous result), putting the extra context into the execution scope only for nodes that run again, a dry mode for rerun previews (walk only the reuse phase, in the scratch store and workspace it was built with, and stop before the first node that would execute), the growing execution scope, run status transitions, skipped nodes and totals (reused nodes cost nothing); pausing before the next node that would execute when the run's pause signal says so (never before a reused node, never after the last one: a run that has nothing left finishes), leaving the rest `pending` and the run `paused` with the node it resumes with; and resuming a paused run in place (its workspace taken up from `refs.json`, the nodes that finished kept with their outputs, its owner updated only once its workspace is taken up, the time paused left out of its duration); and ending a paused run as a cancel would (pending nodes skipped, the run failed as cancelled).
 * @interface create(pipeline, bound request, { to, pauseAfter?, rerun?, dry? }) → a prepared run (run id) whose execute(abort signal?) walks it and resolves to the final (or paused) run; an aborted signal stops the current step and fails the run as cancelled. A checked `pauseAfter` is written as the run's targeted pause request at creation, before its first event (never in dry mode). resume(paused run, its snapshot's pipeline, { nodes, refs, treatments }) → the same, or throws with the run still paused when its workspace can't be taken up. cancelPaused(paused run) → the failed run. requestPause(run id) / withdrawPause(run id) nudge a run this runner executes. Creation and execution are split so a client can subscribe before the first event.
 * @dependsOn step-runner, stack-runner, run-pause, run-workspace, run-store, event-bus, event-journal, execution-scope, run, input-binder, step-path-codec, rerun-plan, pipeline, repo-binding, step-run, pause-request, run-id
 * @rejected Making reruns a separate runner: two walkers that drift. A rerun is a normal run with a plan of reused nodes.
 */
import type { EventPublisher } from '../events/event-bus.js';
import type { EventJournal } from '../events/event-journal.js';
import { withOutputs } from '../execution/execution-scope.js';
import type { ExecutionScope, NodeOutputs } from '../execution/execution-scope.js';
import type { BoundRequest } from '../inputs/input-binder.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { NodeTreatments, RerunPlan } from '../rerun/rerun-plan.js';
import type { Refs } from '../run/refs.js';
import { scopingSlug } from '../run/run-id.js';
import { RUN_FORMAT_VERSION } from '../run/run.js';
import type { RunOwner } from '../run/run.js';
import type { Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import type { RunStore } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { RunWorkspace, RunWorkspaceFactory } from '../workspace/run-workspace.js';
import type { PauseSignal, PauseSignals } from './pause-signal.js';
import type { StackRunner } from './stack-runner.js';
import type { StepRunner } from './step-runner.js';

export interface RunOptions {
  /** Stop after this top-level step. */
  readonly to?: string;
  /** A target checked by pause-target (canonical user form): pause once that node has finished. */
  readonly pauseAfter?: string;
  /** Makes the run a rerun. */
  readonly rerun?: RerunOptions;
  /**
   * A dry walk (a rerun preview, run in a scratch store and workspace): only the reuse phase is
   * walked, and it stops before the first node that would execute. Nodes after that stay pending,
   * the run stays `running`, and a failure is thrown instead of recorded.
   */
  readonly dry?: boolean;
}

export interface RerunOptions {
  readonly plan: RerunPlan;
  /** The folder the pipeline's files are snapshotted from: the project root or the parent's snapshot. */
  readonly pipelineRoot: string;
  /** The pipeline file to record. */
  readonly pipelineFile: string;
}

/** A run that exists on disk and has not started executing yet. */
export interface PreparedRun {
  readonly runId: string;
  /**
   * Walks the run and resolves to its final record; never rejects for a failed step. When `signal`
   * aborts, the current step is stopped and fails as cancelled, the rest is skipped and the run
   * fails with {@link RUN_CANCELLED_ERROR}. A dry run (`dry`) instead resolves to the run as it
   * stands after the reuse phase and rejects on any failure.
   */
  execute(signal?: AbortSignal): Promise<Run>;
}

/** What resuming a paused run starts from. */
export interface ResumeState {
  /** The run's own nodes by storage path, as the pause left them. */
  readonly nodes: ReadonlyMap<string, StepRun>;
  /** Where its branches stand (`refs.json`). */
  readonly refs: Refs;
  /** A rerun's treatments of the nodes from its point, so a resumed patch still patches. */
  readonly treatments?: NodeTreatments;
}

/** How one execution begins: a new run is announced and prepared, a resumed one taken up. */
interface Beginning {
  /** The run's executed time before this execution: 0, or what a paused run had run. */
  readonly ranMs: number;
  /** When this execution started. */
  readonly startedAt: number;
  announce(workspace: RunWorkspace): void;
  prepare(workspace: RunWorkspace): Promise<void>;
  readonly resumed?: ResumeState;
}

/** A node that finished; a resumed run keeps it. */
function finished(node: StepRun | undefined): node is StepRun & { readonly status: 'succeeded' | 'reused' } {
  return node?.status === 'succeeded' || node?.status === 'reused';
}

/** The error of a run that was cancelled. */
export const RUN_CANCELLED_ERROR = 'the run was cancelled';

export class PipelineRunner {
  constructor(
    private readonly store: RunStore,
    private readonly events: EventPublisher,
    private readonly journal: EventJournal,
    private readonly workspaces: RunWorkspaceFactory,
    private readonly steps: StepRunner,
    private readonly stacks: Pick<StackRunner, 'run'>,
    private readonly projectRoot: string,
    private readonly now: () => Date = () => new Date(),
    /** The process that executes the runs, recorded as their owner. */
    private readonly owner?: RunOwner,
    /** The pause signal of each run it executes; without it, runs never pause. */
    private readonly pauses?: PauseSignals,
  ) {}

  /** Whether this runner executes the run right now. */
  public executes(runId: string): boolean {
    return this.pauses?.executes(runId) === true;
  }

  /** A pause request (or its withdrawal) was just written for a run: let its signal look now. */
  public async nudge(runId: string): Promise<void> {
    await this.pauses?.nudge(runId);
  }

  /**
   * Takes up a paused run in place: same id, worktrees and branches, from its next pending node,
   * with the nodes that finished kept as they are. Takes up the workspace first and only then marks
   * the run `running` with this process as its owner, so a workspace that can't be taken up (a
   * deleted branch) throws with the run still `paused`, to be retried. The caller holds the run's
   * claim, so no one resumes it twice.
   */
  public async resume(pipeline: Pipeline, paused: Run, state: ResumeState): Promise<PreparedRun> {
    const runId = paused.id;
    const workspace = this.workspaces.create({
      runId,
      workspaceDir: this.store.workspaceDir(runId),
      repos: Object.values(paused.repos).map(({ name, path, base, baseSha }) => ({ name, path, base, baseSha })),
      recordRefs: refs => this.store.writeRefs(runId, refs),
    });
    try {
      await workspace.resume(state.refs);
    } catch (error) {
      throw new Error(`could not take up the workspace: ${message(error)}`, { cause: error });
    }
    const { pausedBefore, pausedAt: _pausedAt, ...rest } = paused;
    const run: Run = { ...rest, formatVersion: RUN_FORMAT_VERSION, status: 'running', ...this.owner !== undefined ? { owner: { pid: this.owner.pid, host: this.owner.host } } : {} };
    await this.store.writeRun(run);
    const pending = pipeline.steps.map((step, order): StepRun => ({
      path: stepPathCodec.format({ step: step.id }, 'storage'), kind: step.kind, status: 'pending', order, outputs: {}, commits: {},
    }));
    const options: RunOptions = run.to !== undefined ? { to: run.to } : {};
    const beginning: Beginning = {
      ranMs: paused.durationMs ?? 0,
      startedAt: this.now().getTime(),
      announce: () => this.events.publish({ runId, type: 'RunResumed', before: pausedBefore ?? '' }),
      prepare: () => Promise.resolve(),
      resumed: state,
    };
    return { runId, execute: signal => this.execute(pipeline, run, workspace, pending, options, beginning, signal) };
  }

  /**
   * Ends a paused run the way a cancel ends a run: its pending nodes are skipped and the run fails
   * with `the run was cancelled`, keeping the duration it ran. Writes, then publishes (r8). The
   * caller holds the run's claim and has continued the bus after the run's last event.
   */
  public async cancelPaused(paused: Run): Promise<Run> {
    const runId = paused.id;
    const detach = this.journal.attach(runId);
    try {
      for (const node of await this.store.readStepRuns(runId)) {
        if (node.status === 'pending') {
          await this.store.writeStepRun(runId, { ...node, status: 'skipped' });
        }
      }
      const { pausedBefore: _before, pausedAt: _at, ...rest } = paused;
      const durationMs = paused.durationMs ?? 0;
      const final: Run = { ...rest, status: 'failed', finishedAt: this.now().toISOString(), durationMs, error: RUN_CANCELLED_ERROR };
      await this.store.writeRun(final);
      await this.store.removePauseRequest(runId);
      this.events.publish({ runId, type: 'RunFailed', error: RUN_CANCELLED_ERROR, durationMs });
      return final;
    } finally {
      detach();
    }
  }

  /**
   * Creates the run folder, snapshot, `run.json` and a pending status per top-level step. If any of
   * it fails, the folder is removed again and the error is rethrown.
   */
  public async create(pipeline: Pipeline, bound: BoundRequest, options: RunOptions = {}): Promise<PreparedRun> {
    const runId = await this.store.createRun(scopingSlug(pipeline.inputs, bound.inputs));
    const workspace = this.workspaces.create({
      runId,
      workspaceDir: this.store.workspaceDir(runId),
      repos: bound.repos,
      recordRefs: refs => this.store.writeRefs(runId, refs),
    });
    let run: Run;
    let pending: StepRun[];
    // Nothing outside the run folder exists yet, so a failure here removes the folder: no half-made run.
    try {
      const rerun = options.rerun;
      const inputs = await this.store.snapshot(runId, pipeline, rerun?.pipelineRoot ?? this.projectRoot, bound.inputs);
      const extraContext = await this.store.snapshotExtraContext(runId, rerun?.plan.extraContext ?? []);
      run = {
        formatVersion: RUN_FORMAT_VERSION,
        id: runId,
        pipeline: pipeline.name,
        pipelineFile: rerun?.pipelineFile ?? pipeline.sourceFile,
        inputs,
        repos: Object.fromEntries(workspace.bindings.map(binding => [binding.name, binding])),
        ...rerun !== undefined ? { parent: rerun.plan.parent.id, from: rerun.plan.from, mode: rerun.plan.mode } : {},
        ...options.to !== undefined ? { to: options.to } : {},
        status: 'running',
        startedAt: this.now().toISOString(),
        costUsd: 0,
        tokens: { input: 0, output: 0 },
        extraContext,
        warnings: [...rerun?.plan.warnings ?? []],
        ...this.owner !== undefined ? { owner: { pid: this.owner.pid, host: this.owner.host } } : {},
      };
      await this.store.writeRun(run);
      if (options.pauseAfter !== undefined && options.dry !== true) {
        // The same request a Pause now writes, with its target (r26).
        await this.store.writePauseRequest(runId, { requestedAt: run.startedAt, after: options.pauseAfter });
      }
      pending = pipeline.steps.map((step, order): StepRun => ({
        path: stepPathCodec.format({ step: step.id }, 'storage'), kind: step.kind, status: 'pending', order, outputs: {}, commits: {},
      }));
      for (const stepRun of pending) {
        await this.store.writeStepRun(runId, stepRun);
      }
    } catch (error) {
      await this.store.removeRun(runId);
      throw error;
    }
    const beginning: Beginning = {
      ranMs: 0,
      startedAt: Date.parse(run.startedAt),
      announce: ws => {
        this.events.publish({
          runId,
          type: 'RunStarted',
          pipeline: pipeline.name,
          repos: ws.bindings.map(b => b.name),
          ...run.parent !== undefined ? { parent: run.parent, from: run.from, mode: run.mode ?? 'reforge' } : {},
          extraContext: run.extraContext.length,
        });
        for (const message of options.rerun?.plan.warnings ?? []) {
          this.events.publish({ runId, type: 'Warning', message });
        }
      },
      prepare: async ws => {
        await ws.prepare(options.rerun?.plan.restore);
      },
    };
    return { runId, execute: signal => this.execute(pipeline, run, workspace, pending, options, beginning, signal) };
  }

  private async execute(pipeline: Pipeline, created: Run, workspace: RunWorkspace, pending: StepRun[], options: RunOptions, beginning: Beginning, signal?: AbortSignal): Promise<Run> {
    const runId = created.id;
    const detach = this.journal.attach(runId);
    const dry = options.dry === true;
    const pause: PauseSignal | undefined = dry ? undefined : this.pauses?.start(runId);
    const resumed = beginning.resumed;
    let run = created;
    try {
      beginning.announce(workspace);
      // A target written at creation is announced right after the start.
      await pause?.nudge();
      const plan = options.rerun?.plan;
      const reused = plan !== undefined ? { parent: plan.parent.id, nodes: plan.reused } : undefined;
      const treatments = plan?.treatments ?? resumed?.treatments;
      let failure: { error: string; path?: string } | undefined;
      try {
        await beginning.prepare(workspace);
      } catch (error) {
        if (dry) {
          throw error;
        }
        failure = { error: `could not ${resumed !== undefined ? 'take up' : 'prepare'} the workspace: ${message(error)}` };
      }
      let scope: ExecutionScope = { runId, workspace: workspace.path, repos: run.repos, nodeRepos: Object.keys(run.repos), inputs: run.inputs, outputs: {}, outputDir: '' };
      // Only nodes that run again see the extra context; reused nodes get the scope without it.
      const again = (base: ExecutionScope): ExecutionScope => run.extraContext.length > 0 ? { ...base, extraContext: run.extraContext } : base;
      let next = 0;
      for (; failure === undefined && next < pipeline.steps.length; next++) {
        const step = pipeline.steps[next];
        if (step === undefined) {
          break;
        }
        if (cancelled(signal)) {
          failure = { error: RUN_CANCELLED_ERROR };
          break;
        }
        const cancel = signal !== undefined ? { signal } : {};
        const parentNode = reused?.nodes.get(step.id);
        const own = resumed?.nodes.get(step.id);
        if (step.kind !== 'stack' && finished(own)) {
          // Resuming: this node finished before the pause.
          scope = withOutputs(scope, step.id, own.outputs);
          if (step.id === options.to) {
            next++;
            break;
          }
          continue;
        }
        // A dry walk stops before the first node that would execute; a stack that runs again first reuses its slices before the point.
        const stops = dry && parentNode === undefined;
        if (stops && step.kind !== 'stack') {
          break;
        }
        // Pause before a node that would execute (never before a reused one, whose plan a resume wouldn't have).
        if (parentNode === undefined && !finished(own) && await pause?.requested() === true) {
          return await this.pause(run, beginning, step.id);
        }
        let result: { stepRun: StepRun; outputs: NodeOutputs; warnings: readonly string[]; pausedBefore?: string; kept?: true };
        if (step.kind === 'stack') {
          result = await this.stacks.run({
            stack: step, scope: again(scope), workspace, pipeline, order: next,
            ...reused !== undefined ? { reused } : {}, ...treatments !== undefined ? { treatments } : {}, ...stops ? { dry: true } : {}, ...cancel,
            ...pause !== undefined ? { pause } : {}, ...resumed !== undefined ? { resumed: resumed.nodes } : {},
          });
        } else if (reused !== undefined && parentNode !== undefined) {
          const { stepRun, warning } = await this.steps.reuse({ step, node: { step: step.id }, scope, workspace, pipeline, order: next }, parentNode, reused.parent);
          result = { stepRun, outputs: stepRun.outputs, warnings: warning !== undefined ? [warning] : [] };
        } else {
          const treatment = treatments?.of({ step: step.id });
          const stepRun = await this.steps.run({ step, node: { step: step.id }, scope: again(scope), workspace, pipeline, order: next, ...cancel, ...treatment !== undefined ? { treatment } : {} });
          result = { stepRun, outputs: stepRun.outputs, warnings: [] };
        }
        const { stepRun, outputs } = result;
        if (result.warnings.length > 0) {
          run = { ...run, warnings: [...run.warnings, ...result.warnings] };
          await this.store.writeRun(run);
        }
        if (stops) {
          break;
        }
        if (stepRun.status === 'succeeded' || stepRun.status === 'reused') {
          pause?.finished(stepRun.path);
        }
        if (result.pausedBefore !== undefined) {
          return await this.pause(run, beginning, result.pausedBefore);
        }
        if (result.kept !== true) {
          run = addTotals(run, stepRun);
        }
        if (stepRun.status !== 'succeeded' && stepRun.status !== 'reused') {
          failure = { error: cancelled(signal) ? RUN_CANCELLED_ERROR : stepRun.error ?? 'the step failed', path: stepRun.path };
        }
        scope = withOutputs(scope, step.id, outputs);
        if (step.id === options.to) {
          next++;
          break;
        }
      }
      if (dry) {
        return run;
      }
      for (const stepRun of pending.slice(next)) {
        await this.store.writeStepRun(runId, { ...stepRun, status: 'skipped' });
      }
      return await this.finish(run, beginning, failure);
    } catch (error) {
      if (options.dry === true) {
        throw error;
      }
      return await this.finish(run, beginning, { error: cancelled(signal) ? RUN_CANCELLED_ERROR : message(error) });
    } finally {
      // Clears a pause request that came too late: the run paused, finished or failed.
      await this.pauses?.stop(runId);
      detach();
    }
  }

  /** How long the run has executed: before this execution, plus this one so far. */
  private ranMs(beginning: Beginning, at: Date): number {
    return beginning.ranMs + Math.max(0, at.getTime() - beginning.startedAt);
  }

  /** Leaves the run `paused` before `before`; its pending nodes stay pending. Writes, then publishes (r8). */
  private async pause(run: Run, beginning: Beginning, before: string): Promise<Run> {
    const at = this.now();
    const durationMs = this.ranMs(beginning, at);
    const paused: Run = { ...run, status: 'paused', pausedBefore: before, pausedAt: at.toISOString(), durationMs };
    await this.store.writeRun(paused);
    this.events.publish({ runId: run.id, type: 'RunPaused', before, durationMs });
    return paused;
  }

  /** Writes the final status, then publishes it (r8). */
  private async finish(run: Run, beginning: Beginning, failure: { error: string; path?: string } | undefined): Promise<Run> {
    const finishedAt = this.now();
    const durationMs = this.ranMs(beginning, finishedAt);
    const final: Run = {
      ...run,
      status: failure === undefined ? 'succeeded' : 'failed',
      finishedAt: finishedAt.toISOString(),
      durationMs,
      ...failure !== undefined ? { error: failure.error } : {},
    };
    await this.store.writeRun(final);
    if (failure === undefined) {
      this.events.publish({ runId: run.id, type: 'RunFinished', durationMs, costUsd: final.costUsd });
    } else {
      this.events.publish({ runId: run.id, type: 'RunFailed', error: failure.error, durationMs, ...failure.path !== undefined ? { path: failure.path } : {} });
    }
    return final;
  }
}

/** Adds what a node cost; a reused node cost its parent, not this run. */
function addTotals(run: Run, stepRun: StepRun): Run {
  if (stepRun.status === 'reused') {
    return run;
  }
  return {
    ...run,
    costUsd: run.costUsd + (stepRun.costUsd ?? 0),
    tokens: { input: run.tokens.input + (stepRun.tokens?.input ?? 0), output: run.tokens.output + (stepRun.tokens?.output ?? 0) },
  };
}

/** A function, not an inline check, so TypeScript doesn't narrow `aborted` across awaits. */
function cancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
