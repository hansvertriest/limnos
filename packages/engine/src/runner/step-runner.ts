/**
 * @mechanic step-runner
 * @responsibility Own the lifecycle of one agent or command node: from pending to succeeded or failed.
 * @hides A service (Template Method in composition form). Hides the fixed sequence: mark running and emit, pick the executor, resolve context, render prompt/command, execute, forward sink entries to logs/transcript and events, collect outputs, commit by policy, record step-run, emit finished or failed. The fingerprint is computed from the resolved invocation, just before execute. For a rerun it also owns the reused lifecycle: copy the parent's node, resolve the invocation as it would be now, compare its fingerprint with the parent's (a change is a warning, never a failure), record `reused` and emit it. For a patched node: before the sequence, ask run-workspace to replay the node's own parent commits onto the current head, seed its output dir with the previous outputs, and add the patch facts (previous run, previous outputs, and any replay conflict run-workspace reported) to the invocation. A conflict is the agent's to resolve: a command node that meets one fails before it executes (run-workspace aborts the replay). The node's commit concludes the replay; the step-run records that it was patched, from which run, and the conflicts it resolved. Step warnings: one step-warnings collector per execution; each kept warning is written to the node's `warnings` and the run's `stepWarnings` before its step `Warning` event is published; a failed node keeps its warnings; a reused node's copied warnings join the new run's list and are published again after `StepReused`; a patched or fresh node starts clean. Warnings are not part of the fingerprint.
 * @interface run({ step, node, scope, workspace, pipeline, order, signal?, treatment? }) → step-run (a patched node's treatment carries its previous result); reuse(request, parent node, parent run id) → the reused step-run and a warning if its fingerprint changed.
 * @dependsOn step-executor, context-resolver, fingerprinter, fingerprint, template-engine, output-collector, run-workspace, run-store, event-bus, execution-scope, step-run, step-invocation, step-path-codec, pipeline, repo-binding, step-definition, step-path, step-result, rerun-plan, step-warnings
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
import { StepWarnings } from '../warnings/step-warnings.js';
import type { WarningCollector, WarningOutcome } from '../warnings/step-warnings.js';
import type { ReplayOutcome, RunWorkspace } from '../workspace/run-workspace.js';
import type { NodeTreatment, PreviousResult } from '../rerun/rerun-plan.js';

/** The part of run-store the step runner uses. */
export type StepStore = Pick<RunStore, 'writeStepRun' | 'appendStepWarning' | 'nodeDirs' | 'runDir' | 'appendLog' | 'appendTranscript' | 'snapshotFile' | 'copyNode' | 'seedOutputs'>;

/** What a node's workspace does for it: replay (a patched node) and commit. */
export type NodeWorkspace = Pick<RunWorkspace, 'commitStep' | 'replay' | 'abortReplay'>;

export interface NodeRequest {
  readonly step: DeepReadonly<AgentStep | CommandStep>;
  readonly node: NodePath;
  readonly scope: ExecutionScope;
  readonly workspace: NodeWorkspace;
  /** Pipeline-level settings the step inherits. */
  readonly pipeline: Pick<Pipeline, 'defaults' | 'env' | 'steps' | 'inputs'>;
  readonly order: number;
  /** Aborts when the run is cancelled: the executor stops the step and it fails as cancelled. */
  readonly signal?: AbortSignal;
  /** The planner's treatment of the node (r12); without one it runs. A patched node carries its previous result. */
  readonly treatment?: NodeTreatment;
}

/** A patched node's state while it runs: what it patches, its seeded outputs and its replay. */
interface PatchState {
  readonly previous: PreviousResult;
  readonly seeded: Readonly<Record<string, string>>;
  readonly replay: ReplayOutcome;
}

/** A reused node, and a warning when it would not resolve the same now. */
export interface ReuseResult {
  readonly stepRun: StepRun;
  readonly warning?: string;
}

/** The replayed commits of a patched node, for its step-run (none when its parent node committed nothing). */
function replayFields(replay: ReplayOutcome): Partial<StepRun> {
  const replayed = Object.fromEntries(Object.entries(replay.replayed).filter(([, commits]) => commits.length > 0));
  return Object.keys(replayed).length > 0 ? { replayed } : {};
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
    private readonly warnings: StepWarnings = new StepWarnings(),
  ) {}

  public async run(request: NodeRequest): Promise<StepRun> {
    const { step, node, scope, order } = request;
    const runId = scope.runId;
    const path = stepPathCodec.format(node, 'storage');
    const started = this.now();
    const previous = request.treatment?.treatment === 'patch' ? request.treatment.previous : undefined;
    let running: StepRun = { path, kind: step.kind, status: 'running', order, startedAt: started.toISOString(), outputs: {}, commits: {}, ...step.kind === 'agent' ? { repos: [...scope.nodeRepos] } : {}, ...previous !== undefined ? { patchedFrom: previous.run } : {} };
    await this.store.writeStepRun(runId, running);
    this.events.publish({ runId, type: 'StepStarted', path, kind: step.kind, ...previous !== undefined ? { patch: true as const } : {} });

    let result: StepResult | undefined;
    let fingerprint: Fingerprint | undefined;
    // One collector per execution: a patched or fresh node starts without warnings (r20).
    const recorder = new WarningRecorder(this.warnings.open(path), runId, () => running, this.store, this.events, this.warnings);
    try {
      const found = this.executors.executorFor(step.kind);
      if (!found.ok) {
        throw new StepFailure(found.error);
      }
      let patch: PatchState | undefined;
      if (previous !== undefined) {
        patch = await this.patch(request, previous, path);
        running = { ...running, ...replayFields(patch.replay) };
      }
      const dirs = await this.store.nodeDirs(runId, path);
      const invocation = await this.invocation(request, path, dirs, patch);
      fingerprint = await this.fingerprints.fingerprint({
        step, invocation, inputs: scope.inputs, runId, runDir: this.store.runDir(runId),
        ...previous !== undefined ? { basis: { ...previous.fingerprint !== undefined ? { fingerprint: previous.fingerprint.hash } : {}, commits: previous.commits } } : {},
      });
      if (request.signal?.aborted === true) {
        throw new StepFailure(CANCELLED_ERROR);
      }
      result = await found.executor.execute(invocation, this.sink(runId, path, recorder), request.signal);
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
      const resolved = patch !== undefined && patch.replay.conflicts.length > 0
        ? { resolvedConflicts: patch.replay.conflicts.map(({ repo, files }) => ({ repo, files })) }
        : {};
      await recorder.settled();
      const finished = this.finish(running, started, result, { ...recorder.fields(), status: 'succeeded', fingerprint, outputs: collected.outputs, commits: commit.commits, ...resolved });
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
      // A failed node keeps the warnings it gave.
      await recorder.settled();
      const failed = this.finish(running, started, error instanceof StepFailure ? error.result ?? result : result, { ...recorder.fields(), status: 'failed', error: message, ...fingerprint !== undefined ? { fingerprint } : {} });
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
    // A reused node keeps its warnings (r20): they join this run's list and are published again after StepReused.
    const kept = reused.warnings ?? [];
    for (const message of kept) {
      try {
        await this.store.appendStepWarning(runId, this.warnings.runEntry(path, message));
      } catch {
        // r19: storage trouble with a warning is no reason to fail the node.
      }
    }
    this.events.publish({ runId, type: 'StepReused', path, from });
    for (const message of kept) {
      this.events.publish({ runId, type: 'Warning', path, message, source: 'step' });
    }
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

  /**
   * A patched node's start: run-workspace replays its own parent commits (r13), and its output dir
   * is seeded with copies of its previous outputs (r16). A command node can't resolve a replay
   * conflict, so the replay is aborted and the node fails before it executes (r19).
   */
  private async patch(request: NodeRequest, previous: PreviousResult, path: string): Promise<PatchState> {
    const { node, step, workspace, scope } = request;
    const replay = await workspace.replay(node, previous.commits);
    if (replay.conflicts.length > 0 && step.kind === 'command') {
      await workspace.abortReplay(node);
      const where = replay.conflicts.map(conflict => `${conflict.repo} (${conflict.files.join(', ')})`).join('; ');
      throw new StepFailure(`replaying the step's previous commits from run ${previous.run} conflicted in ${where}; a command step can't resolve a conflict, so the replay was undone`);
    }
    const seeded = await this.store.seedOutputs(previous, scope.runId, path);
    return { previous, seeded, replay };
  }

  /** Resolves context, renders templates and settles cwd and env: the fully resolved invocation. */
  private async invocation(request: NodeRequest, path: string, dirs: NodeDirs, patch?: PatchState): Promise<StepInvocation> {
    const { step, pipeline } = request;
    const scope = forNode(request.scope, dirs.out);
    const repoDirs = Object.fromEntries(Object.values(scope.repos).map(repo => [repo.name, repo.worktree]));
    const env = { ...pipeline.env, ...step.env };
    if (step.kind === 'command') {
      return { kind: 'command', command: this.templates.renderCommand(step.run, scope), cwd: this.cwd(step.cwd, scope), env, outputDir: dirs.out, repoDirs, context: [] };
    }
    const context = await this.context.resolve(step.context, { scope, node: path, pipeline, ...patch !== undefined ? { previousOutputs: patch.seeded } : {} });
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
      ...patch !== undefined
        ? { patch: { previousRun: patch.previous.run, previousOutputs: Object.keys(patch.seeded).sort(), conflicts: patch.replay.conflicts } }
        : {},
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
  private sink(runId: string, path: string, recorder: WarningRecorder): ExecutionSink {
    return {
      warning: raw => recorder.add(raw),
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

/**
 * Records one node execution's kept warnings: the node's `warnings` and the run's `stepWarnings`
 * are written, one warning after another, before its step Warning event is published (r8). A write
 * that fails never fails the node (r19): the event is still published.
 */
class WarningRecorder {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly collector: WarningCollector,
    private readonly runId: string,
    private readonly current: () => StepRun,
    private readonly store: Pick<StepStore, 'writeStepRun' | 'appendStepWarning'>,
    private readonly events: EventPublisher,
    private readonly rules: Pick<StepWarnings, 'runEntry'>,
  ) {}

  public add(raw: string): Promise<WarningOutcome> {
    const outcome = this.collector.add(raw);
    if (!outcome.kept) {
      return Promise.resolve(outcome);
    }
    const { path } = this.collector;
    const warnings = this.collector.list();
    this.chain = this.chain.then(async () => {
      try {
        await this.store.writeStepRun(this.runId, { ...this.current(), warnings });
        await this.store.appendStepWarning(this.runId, this.rules.runEntry(path, outcome.message));
      } catch {
        // r19: storage trouble is no reason to fail the step.
      }
      this.events.publish({ runId: this.runId, type: 'Warning', path, message: outcome.message, source: 'step' });
    });
    return this.chain.then(() => outcome);
  }

  /**
   * Closes the recorder and resolves once every kept warning is written and published. A `warn`
   * that comes in later (an in-flight tool call after a cancel or `maxTurns`) is answered "not
   * recorded" and writes nothing, so it can never put the running step-run over the final one (r19).
   */
  public settled(): Promise<void> {
    this.collector.close();
    return this.chain;
  }

  /** The node's warnings for its step-run, absent when there are none. */
  public fields(): Pick<StepRun, 'warnings'> {
    const warnings = this.collector.list();
    return warnings.length > 0 ? { warnings } : {};
  }
}
