/**
 * @mechanic pipeline-runner
 * @responsibility Own a run from creation to its final status: walk the steps in order, stop on failure, stop after `to`, stop when cancelled, and skip reused nodes.
 * @hides A service. Hides run creation (store, snapshot, workspace, journal, the owner process it records in `run.json`), dispatching each top-level step to step-runner or stack-runner, applying a rerun plan (record parent, from, mode and extra context, snapshot from the right root, restore branches, reuse the nodes before the point and collect their warnings, pass each later node its treatment and previous result), putting the extra context into the execution scope only for nodes that run again, a dry mode for rerun previews (walk only the reuse phase, in the scratch store and workspace it was built with, and stop before the first node that would execute), the growing execution scope, run status transitions, skipped nodes and totals (reused nodes cost nothing).
 * @interface create(pipeline, bound request, { to, rerun?, dry? }) → a prepared run (run id) whose execute(abort signal?) walks it and resolves to the final run; an aborted signal stops the current step and fails the run as cancelled. Creation and execution are split so a client can subscribe before the first event.
 * @dependsOn step-runner, stack-runner, run-workspace, run-store, event-bus, event-journal, execution-scope, run, input-binder, step-path-codec, rerun-plan, pipeline, repo-binding, step-run
 * @rejected Making reruns a separate runner: two walkers that drift. A rerun is a normal run with a plan of reused nodes.
 */
import type { EventPublisher } from '../events/event-bus.js';
import type { EventJournal } from '../events/event-journal.js';
import { withOutputs } from '../execution/execution-scope.js';
import type { ExecutionScope, NodeOutputs } from '../execution/execution-scope.js';
import type { BoundRequest } from '../inputs/input-binder.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { RerunPlan } from '../rerun/rerun-plan.js';
import { RUN_FORMAT_VERSION } from '../run/run.js';
import type { RunOwner } from '../run/run.js';
import type { Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import type { RunStore } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { RunWorkspace, RunWorkspaceFactory } from '../workspace/run-workspace.js';
import type { StackRunner } from './stack-runner.js';
import type { StepRunner } from './step-runner.js';

export interface RunOptions {
  /** Stop after this top-level step. */
  readonly to?: string;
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
  ) {}

  /**
   * Creates the run folder, snapshot, `run.json` and a pending status per top-level step. If any of
   * it fails, the folder is removed again and the error is rethrown.
   */
  public async create(pipeline: Pipeline, bound: BoundRequest, options: RunOptions = {}): Promise<PreparedRun> {
    const runId = await this.store.createRun();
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
        warnings: [],
        ...this.owner !== undefined ? { owner: { pid: this.owner.pid, host: this.owner.host } } : {},
      };
      await this.store.writeRun(run);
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
    return { runId, execute: signal => this.execute(pipeline, run, workspace, pending, options, signal) };
  }

  private async execute(pipeline: Pipeline, created: Run, workspace: RunWorkspace, pending: StepRun[], options: RunOptions, signal?: AbortSignal): Promise<Run> {
    const runId = created.id;
    const detach = this.journal.attach(runId);
    const started = Date.parse(created.startedAt);
    let run = created;
    try {
      this.events.publish({
        runId,
        type: 'RunStarted',
        pipeline: pipeline.name,
        repos: workspace.bindings.map(b => b.name),
        ...run.parent !== undefined ? { parent: run.parent, from: run.from, mode: run.mode ?? 'reforge' } : {},
        extraContext: run.extraContext.length,
      });
      const plan = options.rerun?.plan;
      const reused = plan !== undefined ? { parent: plan.parent.id, nodes: plan.reused } : undefined;
      const dry = options.dry === true;
      let failure: { error: string; path?: string } | undefined;
      try {
        await workspace.prepare(plan?.restore);
      } catch (error) {
        if (dry) {
          throw error;
        }
        failure = { error: `could not prepare the workspace: ${message(error)}` };
      }
      let scope: ExecutionScope = { runId, workspace: workspace.path, repos: run.repos, inputs: run.inputs, outputs: {}, outputDir: '' };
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
        // A dry walk stops before the first node that would execute; a stack that runs again first reuses its slices before the point.
        const stops = dry && parentNode === undefined;
        if (stops && step.kind !== 'stack') {
          break;
        }
        let result: { stepRun: StepRun; outputs: NodeOutputs; warnings: readonly string[] };
        if (step.kind === 'stack') {
          result = await this.stacks.run({
            stack: step, scope: again(scope), workspace, pipeline, order: next,
            ...reused !== undefined ? { reused } : {}, ...plan !== undefined ? { treatments: plan.treatments } : {}, ...stops ? { dry: true } : {}, ...cancel,
          });
        } else if (reused !== undefined && parentNode !== undefined) {
          const { stepRun, warning } = await this.steps.reuse({ step, node: { step: step.id }, scope, workspace, pipeline, order: next }, parentNode, reused.parent);
          result = { stepRun, outputs: stepRun.outputs, warnings: warning !== undefined ? [warning] : [] };
        } else {
          const treatment = plan?.treatments.of({ step: step.id });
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
        run = addTotals(run, stepRun);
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
      return await this.finish(run, started, failure);
    } catch (error) {
      if (options.dry === true) {
        throw error;
      }
      return await this.finish(run, started, { error: cancelled(signal) ? RUN_CANCELLED_ERROR : message(error) });
    } finally {
      detach();
    }
  }

  /** Writes the final status, then publishes it (r8). */
  private async finish(run: Run, started: number, failure: { error: string; path?: string } | undefined): Promise<Run> {
    const finishedAt = this.now();
    const durationMs = finishedAt.getTime() - started;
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
