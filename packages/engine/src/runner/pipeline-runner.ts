/**
 * @mechanic pipeline-runner
 * @responsibility Own a run from creation to its final status: walk the steps in order, stop on failure, stop after `to`, and skip reused nodes.
 * @hides A service. Hides run creation (store, snapshot, workspace, journal), dispatching each top-level step to step-runner (stacks fail as not supported until stack-runner lands), the growing execution scope, run status transitions, skipped nodes and totals. Applying a rerun plan arrives with rerun-planner.
 * @interface create(pipeline, bound request, { to }) → a prepared run (run id) whose execute() walks it and resolves to the final run. Creation and execution are split so a client can subscribe before the first event.
 * @dependsOn step-runner, run-workspace, run-store, event-bus, event-journal, execution-scope, run, input-binder, step-path-codec
 * @rejected Making reruns a separate runner: two walkers that drift. A rerun is a normal run with a plan of reused nodes.
 */
import type { EventPublisher } from '../events/event-bus.js';
import type { EventJournal } from '../events/event-journal.js';
import { withOutputs } from '../execution/execution-scope.js';
import type { ExecutionScope } from '../execution/execution-scope.js';
import type { BoundRequest } from '../inputs/input-binder.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import { RUN_FORMAT_VERSION } from '../run/run.js';
import type { Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import type { RunStore } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { RunWorkspace, RunWorkspaceFactory } from '../workspace/run-workspace.js';
import type { StepRunner } from './step-runner.js';

export interface RunOptions {
  /** Stop after this top-level step. */
  readonly to?: string;
}

/** A run that exists on disk and has not started executing yet. */
export interface PreparedRun {
  readonly runId: string;
  /** Walks the run and resolves to its final record; never rejects for a failed step. */
  execute(): Promise<Run>;
}

export class PipelineRunner {
  constructor(
    private readonly store: RunStore,
    private readonly events: EventPublisher,
    private readonly journal: EventJournal,
    private readonly workspaces: RunWorkspaceFactory,
    private readonly steps: StepRunner,
    private readonly projectRoot: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Creates the run folder, snapshot, `run.json` and a pending status per top-level step. */
  public async create(pipeline: Pipeline, bound: BoundRequest, options: RunOptions = {}): Promise<PreparedRun> {
    const runId = await this.store.createRun();
    const workspace = this.workspaces.create({
      runId,
      workspaceDir: this.store.workspaceDir(runId),
      repos: bound.repos,
      recordRefs: refs => this.store.writeRefs(runId, refs),
    });
    const inputs = await this.store.snapshot(runId, pipeline, this.projectRoot, bound.inputs);
    const run: Run = {
      formatVersion: RUN_FORMAT_VERSION,
      id: runId,
      pipeline: pipeline.name,
      pipelineFile: pipeline.sourceFile,
      inputs,
      repos: Object.fromEntries(workspace.bindings.map(binding => [binding.name, binding])),
      ...options.to !== undefined ? { to: options.to } : {},
      status: 'running',
      startedAt: this.now().toISOString(),
      costUsd: 0,
      tokens: { input: 0, output: 0 },
      warnings: [],
    };
    await this.store.writeRun(run);
    const pending = pipeline.steps.map((step, order): StepRun => ({
      path: stepPathCodec.format({ step: step.id }, 'storage'), kind: step.kind, status: 'pending', order, outputs: {}, commits: {},
    }));
    for (const stepRun of pending) {
      await this.store.writeStepRun(runId, stepRun);
    }
    return { runId, execute: () => this.execute(pipeline, run, workspace, pending, options) };
  }

  private async execute(pipeline: Pipeline, created: Run, workspace: RunWorkspace, pending: StepRun[], options: RunOptions): Promise<Run> {
    const runId = created.id;
    const detach = this.journal.attach(runId);
    const started = Date.parse(created.startedAt);
    let run = created;
    try {
      this.events.publish({ runId, type: 'RunStarted', pipeline: pipeline.name, repos: workspace.bindings.map(b => b.name) });
      let failure: { error: string; path?: string } | undefined;
      try {
        await workspace.prepare();
      } catch (error) {
        failure = { error: `could not prepare the workspace: ${message(error)}` };
      }
      let scope: ExecutionScope = { runId, workspace: workspace.path, repos: run.repos, inputs: run.inputs, outputs: {}, outputDir: '' };
      let next = 0;
      for (; failure === undefined && next < pipeline.steps.length; next++) {
        const step = pipeline.steps[next];
        if (step === undefined) {
          break;
        }
        const stepRun = step.kind === 'stack'
          ? await this.unsupportedStack(runId, pending[next])
          : await this.steps.run({ step, node: { step: step.id }, scope, workspace, pipeline, order: next });
        run = addTotals(run, stepRun);
        if (stepRun.status !== 'succeeded') {
          failure = { error: stepRun.error ?? 'the step failed', path: stepRun.path };
        }
        scope = withOutputs(scope, step.id, stepRun.outputs);
        if (step.id === options.to) {
          next++;
          break;
        }
      }
      for (const stepRun of pending.slice(next)) {
        await this.store.writeStepRun(runId, { ...stepRun, status: 'skipped' });
      }
      return await this.finish(run, started, failure);
    } catch (error) {
      return await this.finish(run, started, { error: message(error) });
    } finally {
      detach();
    }
  }

  /** Stacks need the stack-runner (build step 3); until then a stack fails clearly. */
  private async unsupportedStack(runId: string, pending: StepRun | undefined): Promise<StepRun> {
    const path = pending?.path ?? '';
    const at = this.now().toISOString();
    const error = 'foreach stacks are not supported yet (they arrive in build step 3)';
    const failed: StepRun = { path, kind: 'stack', status: 'failed', order: pending?.order ?? 0, startedAt: at, finishedAt: at, durationMs: 0, outputs: {}, commits: {}, error };
    await this.store.writeStepRun(runId, failed);
    this.events.publish({ runId, type: 'StepFailed', path, error, durationMs: 0 });
    return failed;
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

function addTotals(run: Run, stepRun: StepRun): Run {
  return {
    ...run,
    costUsd: run.costUsd + (stepRun.costUsd ?? 0),
    tokens: { input: run.tokens.input + (stepRun.tokens?.input ?? 0), output: run.tokens.output + (stepRun.tokens?.output ?? 0) },
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
