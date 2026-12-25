/**
 * @mechanic step-runner
 * @responsibility Own the lifecycle of one agent or command node: from pending to succeeded or failed.
 * @hides A service (Template Method in composition form). Hides the fixed sequence: mark running and emit, pick the executor, resolve context, render prompt/command, execute, forward sink entries to logs/transcript and events, collect outputs, commit by policy, record step-run, emit finished or failed. The fingerprint is computed from the resolved invocation, just before execute. For a rerun it also owns the reused lifecycle: copy the parent's node, resolve the invocation as it would be now, compare its fingerprint with the parent's (a change is a warning, never a failure), record `reused` and emit it.
 * @interface run({ step, node, scope, workspace, settings, order }) → step-run; reuse(request, parent node, parent run id) → the reused step-run and a warning if its fingerprint changed.
 * @dependsOn step-executor, context-resolver, fingerprinter, fingerprint, template-engine, output-collector, run-workspace, run-store, event-bus, execution-scope, step-run, step-invocation, step-path-codec, pipeline, repo-binding, step-definition, step-path, step-result
 * @rejected Spreading these phases over the pipeline runner and the executors: then agent and command steps each repeat the bookkeeping and miss steps.
 * @invariant The status is written before the matching event is published (r8).
 */
import type { ContextResolver } from '../context/context-resolver.js';
import type { EventPublisher } from '../events/event-bus.js';
import { forNode, withoutExtraContext } from '../execution/execution-scope.js';
import type { ExecutionScope } from '../execution/execution-scope.js';
import type { Fingerprint, FingerprintComponent } from '../fingerprint/fingerprint.js';
import type { Fingerprinter } from '../fingerprint/fingerprinter.js';
import { CANCELLED_ERROR } from '../execution/step-executor.js';
import type { ExecutionSink, ExecutorRegistry } from '../execution/step-executor.js';
import type { StepInvocation } from '../execution/step-invocation.js';
import type { StepResult } from '../execution/step-result.js';
import type { OutputCollector } from '../output/output-collector.js';
import type { DeepReadonly, Pipeline } from '../pipeline/pipeline.js';
import type { StepRun } from '../run/step-run.js';
import type { AgentStep, CommandStep } from '../schema/pipeline-schema.js';
import type { NodeDirs, RunStore } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { NodePath } from '../step-path/step-path.js';
import type { TemplateEngine } from '../template/template-engine.js';
import type { RunWorkspace } from '../workspace/run-workspace.js';

/** The part of run-store the step runner uses. */
export type StepStore = Pick<RunStore, 'writeStepRun' | 'nodeDirs' | 'runDir' | 'appendLog' | 'appendTranscript' | 'snapshotFile' | 'copyNode'>;

export interface NodeRequest {
  readonly step: DeepReadonly<AgentStep | CommandStep>;
  readonly node: NodePath;
  readonly scope: ExecutionScope;
  readonly workspace: Pick<RunWorkspace, 'commitStep'>;
  /** Pipeline-level settings the step inherits. */
  readonly pipeline: Pick<Pipeline, 'defaults' | 'env'>;
  readonly order: number;
  /** Aborts when the run is cancelled: the executor stops the step and it fails as cancelled. */
  readonly signal?: AbortSignal;
}

/** A reused node, and a warning when it would not resolve the same now. */
export interface ReuseResult {
  readonly stepRun: StepRun;
  readonly warning?: string;
}

/** A failure inside the sequence, with the result so far (exit code, cost). */
class StepFailure extends Error {
  constructor(message: string, public readonly result?: StepResult) {
    super(message);
  }
}

export class StepRunner {
  constructor(
    private readonly executors: ExecutorRegistry,
    private readonly context: ContextResolver,
    private readonly templates: TemplateEngine,
    private readonly outputs: OutputCollector,
    private readonly fingerprints: Pick<Fingerprinter, 'fingerprint' | 'diff'>,
    private readonly store: StepStore,
    private readonly events: EventPublisher,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public async run(request: NodeRequest): Promise<StepRun> {
    const { step, node, scope, order } = request;
    const runId = scope.runId;
    const path = stepPathCodec.format(node, 'storage');
    const started = this.now();
    const running: StepRun = { path, kind: step.kind, status: 'running', order, startedAt: started.toISOString(), outputs: {}, commits: {} };
    await this.store.writeStepRun(runId, running);
    this.events.publish({ runId, type: 'StepStarted', path, kind: step.kind });

    let result: StepResult | undefined;
    let fingerprint: Fingerprint | undefined;
    try {
      const found = this.executors.executorFor(step.kind);
      if (!found.ok) {
        throw new StepFailure(found.error);
      }
      const dirs = await this.store.nodeDirs(runId, path);
      const invocation = await this.invocation(request, path, dirs);
      fingerprint = await this.fingerprints.fingerprint({ step, invocation, inputs: scope.inputs, runId, runDir: this.store.runDir(runId) });
      if (request.signal?.aborted === true) {
        throw new StepFailure(CANCELLED_ERROR);
      }
      result = await found.executor.execute(invocation, this.sink(runId, path), request.signal);
      if (!result.ok) {
        throw new StepFailure(result.error ?? 'the step failed', result);
      }
      const collected = await this.outputs.collect({ runId, node: path, step, result, repoNames: Object.keys(scope.repos) });
      if (!collected.ok) {
        throw new StepFailure(collected.errors.join('; '), result);
      }
      const commit = await request.workspace.commitStep(node, step.git.commit);
      if (!commit.ok) {
        throw new StepFailure(commit.error, result);
      }
      const finished = this.finish(running, started, result, { status: 'succeeded', fingerprint, outputs: collected.outputs, commits: commit.commits });
      await this.store.writeStepRun(runId, finished);
      this.events.publish({
        runId,
        type: 'StepFinished',
        path,
        durationMs: finished.durationMs ?? 0,
        outputs: finished.outputs,
        ...finished.costUsd !== undefined ? { costUsd: finished.costUsd } : {},
        ...finished.turns !== undefined ? { turns: finished.turns } : {},
      });
      return finished;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = this.finish(running, started, error instanceof StepFailure ? error.result ?? result : result, { status: 'failed', error: message, ...fingerprint !== undefined ? { fingerprint } : {} });
      await this.store.writeStepRun(runId, failed);
      this.events.publish({ runId, type: 'StepFailed', path, error: message, durationMs: failed.durationMs ?? 0 });
      return failed;
    }
  }

  /**
   * Reuses a node of a parent run: copies its files, marks it `reused` and emits that. Its
   * fingerprint as it would resolve now (current pipeline and files, this run's scope) is compared
   * with the parent's; when they differ a warning event names the changed components. The parent's
   * fingerprint is kept, since that is what produced the outputs.
   */
  public async reuse(request: NodeRequest, parent: StepRun, parentRunId: string): Promise<ReuseResult> {
    const { node, order } = request;
    // A reused node never gets the extra context, so it resolves as it did in the parent.
    const scope = withoutExtraContext(request.scope);
    const runId = scope.runId;
    const path = stepPathCodec.format(node, 'storage');
    const copied = await this.store.copyNode(parentRunId, runId, path) ?? parent;
    const from = copied.reusedFrom ?? parentRunId;
    const reused: StepRun = { ...copied, status: 'reused', order, reusedFrom: from };
    let changed: FingerprintComponent[] = [];
    let problem: string | undefined;
    try {
      const dirs = await this.store.nodeDirs(runId, path);
      const now = await this.fingerprints.fingerprint({
        step: request.step, invocation: await this.invocation({ ...request, scope }, path, dirs), inputs: scope.inputs, runId, runDir: this.store.runDir(runId),
      });
      // The extra context a node got and what it patched in an earlier run are history, not a change: a reused node gets neither.
      changed = parent.fingerprint === undefined ? [] : this.fingerprints.diff(parent.fingerprint, now).filter(name => name !== 'extraContext' && name !== 'basis');
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    await this.store.writeStepRun(runId, reused);
    this.events.publish({ runId, type: 'StepReused', path, from });
    const user = stepPathCodec.format(node, 'user');
    if (problem !== undefined) {
      const warning = `reused step \`${user}\` could not be compared with run ${parentRunId}: ${problem}`;
      this.events.publish({ runId, type: 'Warning', path, message: warning });
      return { stepRun: reused, warning };
    }
    if (changed.length > 0) {
      const warning = `reused step \`${user}\` changed since run ${parentRunId}: ${changed.join(', ')}`;
      this.events.publish({ runId, type: 'Warning', path, message: warning, changed });
      return { stepRun: reused, warning };
    }
    return { stepRun: reused };
  }

  /** Resolves context, renders templates and settles cwd and env: the fully resolved invocation. */
  private async invocation(request: NodeRequest, path: string, dirs: NodeDirs): Promise<StepInvocation> {
    const { step, pipeline } = request;
    const scope = forNode(request.scope, dirs.out);
    const repoDirs = Object.fromEntries(Object.values(scope.repos).map(repo => [repo.name, repo.worktree]));
    const env = { ...pipeline.env, ...step.env };
    if (step.kind === 'command') {
      return { kind: 'command', command: this.templates.renderCommand(step.run, scope), cwd: this.cwd(step.cwd, scope), env, outputDir: dirs.out, repoDirs, context: [] };
    }
    const context = await this.context.resolve(step.context, { scope, node: path });
    const defaults = pipeline.defaults;
    const model = step.model ?? defaults.model;
    const tools = step.tools ?? defaults.tools;
    const maxTurns = step.maxTurns ?? defaults.maxTurns;
    return {
      kind: 'agent',
      prompt: this.templates.render(step.prompt, scope),
      ...step.instructions !== undefined ? { instructionsPath: this.store.snapshotFile(scope.runId, step.instructions) } : {},
      ...model !== undefined ? { model } : {},
      ...tools !== undefined ? { tools } : {},
      permissionMode: step.permissionMode ?? defaults.permissionMode,
      ...maxTurns !== undefined ? { maxTurns } : {},
      cwd: scope.workspace,
      env,
      outputDir: dirs.out,
      outputs: step.outputs.map(output => output.file),
      repoDirs,
      context,
    };
  }

  /** `workspace`, `output` or a repo name → a folder. */
  private cwd(cwd: string, scope: ExecutionScope): string {
    if (cwd === 'workspace') {
      return scope.workspace;
    }
    if (cwd === 'output') {
      return scope.outputDir;
    }
    const repo = scope.repos[cwd];
    if (repo === undefined) {
      throw new StepFailure(`cwd: no repo \`${cwd}\``);
    }
    return repo.worktree;
  }

  /** Saves what the executor streams, then publishes it (r8). */
  private sink(runId: string, path: string): ExecutionSink {
    return {
      log: (stream, text) => {
        this.store.appendLog(runId, path, stream, text);
        this.events.publish({ runId, type: 'Log', path, stream, text });
      },
      message: (role, text) => {
        this.store.appendTranscript(runId, path, { type: 'message', role, text });
        this.events.publish({ runId, type: 'Message', path, role, text });
      },
    };
  }

  private finish(running: StepRun, started: Date, result: StepResult | undefined, change: Partial<StepRun>): StepRun {
    const finishedAt = this.now();
    return {
      ...running,
      ...change,
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - started.getTime(),
      ...result?.exitCode !== undefined ? { exitCode: result.exitCode } : {},
      ...result?.costUsd !== undefined ? { costUsd: result.costUsd } : {},
      ...result?.tokens !== undefined ? { tokens: result.tokens } : {},
      ...result?.turns !== undefined ? { turns: result.turns } : {},
    };
  }
}
