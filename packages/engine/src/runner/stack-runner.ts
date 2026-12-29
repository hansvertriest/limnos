/**
 * @mechanic stack-runner
 * @responsibility Run a stack node: expand `foreach` over the slice list and run its sub-steps once per slice, each slice on its own stacked branch.
 * @hides A service. Hides reading the validated slice list, slice keys, the sub-nodes' run order, which repos a slice applies to, opening the slice branch per repo, the slice's execution scope (slice, position, branch, the slice list, the earlier slices' outputs, and the slice's repos as the node's repos), restricting commits to the slice's repos, stopping at the first failed node (the rest are skipped), the stack's aggregated outputs (each output as the list across slices), and in a rerun reusing the slices before the point (their branches were restored, their nodes are copied through step-runner) or the whole stack when the point is after it; a dry mode for rerun previews that reuses the slices before the point and stops before the first slice that would run; pausing before the next sub-node that would run (between sub-steps and between slices, never before a reused one) and taking up a paused stack where it stopped (its finished slices and sub-nodes are kept as they are, a half-done slice continues on its open branch); and in a patch, matching the slice list as it is now against the parent's by slice id (a kept slice is patched, a new one runs fresh, a dropped one is left out with a warning), opening each slice branch on the patched head of the slice before it, so every later slice is restacked by its sub-nodes replaying their own commits, only in the repos the slice lists now (a range in a dropped repo is left out with a warning).
 * @interface run({ stack, scope, workspace, pipeline, order, reused?, treatments?, dry?, pause?, resumed? }) → the stack's step-run, its aggregated outputs and the reuse and slice-list warnings (dropped slices, and inherited extra context for a dropped slice), and `pausedBefore` when it paused (the stack is then `pending` again); the sub-nodes are recorded through run-store. It reports each finished sub-node and each finished slice to the pause signal, and once it knows the slice list it checks a pending target that names one of its slices (pause-target.locate).
 * @dependsOn step-runner, run-pause, pause-target, run-workspace, run-store, step-path-codec, event-bus, execution-scope, slice, step-run, step-path, pipeline, pipeline-schema, step-definition, validation-error, rerun-plan, extra-context, extra-context-targeting
 * @rejected A generic `foreach` in the pipeline runner: stacking branches per repo is not generic iteration, and mixing it in makes the runner own git.
 * @invariant Every state change is written through run-store before its event is published (r8).
 */
import type { EventPublisher } from '../events/event-bus.js';
import type { ExecutionScope, NodeOutputs } from '../execution/execution-scope.js';
import { withOutputs } from '../execution/execution-scope.js';
import type { DeepReadonly, Pipeline } from '../pipeline/pipeline.js';
import type { StepRun } from '../run/step-run.js';
import { extraContextTargeting } from '../context/extra-context-targeting.js';
import { parseSliceList } from '../schema/pipeline-schema.js';
import type { Slice, StackStep } from '../schema/pipeline-schema.js';
import type { RunStore } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { NodePath, SlicePosition } from '../step-path/step-path.js';
import type { RunWorkspace } from '../workspace/run-workspace.js';
import type { NodeWorkspace, StepRunner } from './step-runner.js';
import type { NodeTreatments } from '../rerun/rerun-plan.js';
import type { PauseSignal } from './pause-signal.js';
import { pauseTarget } from './pause-target.js';

/** The part of the run's pause signal a stack uses. */
export type StackPause = Pick<PauseSignal, 'requested' | 'finished' | 'target' | 'missing'>;

/** The part of run-store the stack runner uses. */
export type StackStore = Pick<RunStore, 'writeStepRun' | 'readRunFile' | 'copyNode'>;

/** In a rerun: the parent run and its state of every node to reuse, by storage path. */
export interface ReusedNodes {
  readonly parent: string;
  readonly nodes: ReadonlyMap<string, StepRun>;
}

export interface StackRequest {
  readonly stack: DeepReadonly<StackStep>;
  /** The scope after the steps before the stack. */
  readonly scope: ExecutionScope;
  readonly workspace: Pick<RunWorkspace, 'openSlice' | 'commitStep' | 'sliceBranch' | 'replay' | 'abortReplay'>;
  readonly pipeline: Pick<Pipeline, 'defaults' | 'env' | 'steps' | 'inputs'>;
  /** The stack's place among the top-level steps; its sub-nodes sort between it and the next step. */
  readonly order: number;
  /** In a rerun: the nodes to reuse. With the stack itself among them, the whole stack is reused. */
  readonly reused?: ReusedNodes;
  /** In a rerun: the planner's treatment of each node from the point (r12). */
  readonly treatments?: NodeTreatments;
  /** Aborts when the run is cancelled; handed to every sub-step. */
  readonly signal?: AbortSignal;
  /**
   * A dry walk (a rerun preview): reuse the slices before the point, then stop before the first
   * slice that would run. Nothing executes, no slice branch is opened, and the stack stays pending.
   */
  readonly dry?: boolean;
  /**
   * Asked before each sub-node that would run, except the stack's first: whether to pause instead.
   * Told of each sub-node and slice that finished, and of a target slice the list doesn't have.
   */
  readonly pause?: StackPause;
  /**
   * A paused run resuming: this run's own nodes by storage path. Nodes that finished (succeeded or
   * reused) are kept as they are; a stack that finished is kept whole.
   */
  readonly resumed?: ReadonlyMap<string, StepRun>;
}

export interface StackResult {
  readonly stepRun: StepRun;
  /** Each sub-step output name → its paths across slices, in slice then sub-step order. */
  readonly outputs: NodeOutputs;
  /** Reused nodes whose fingerprint changed. */
  readonly warnings: readonly string[];
  /** The stack paused: the sub-node it resumes with, in storage form. */
  readonly pausedBefore?: string;
  /** Resuming: the stack had finished before the pause, so it is kept as it was (its cost is counted already). */
  readonly kept?: true;
}

/** One slice to run, with everything its nodes need. */
interface SliceJob {
  readonly slice: Slice;
  readonly position: SlicePosition;
  /** The stack's whole slice list. */
  readonly list: readonly Slice[];
  readonly nodes: readonly StepRun[];
}

/** What a slice produced: outputs by sub-step id, and every node's final state. */
interface SliceOutcome {
  readonly outputs: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly runs: readonly StepRun[];
  readonly error?: string;
  readonly warnings?: readonly string[];
  /** The slice paused before this sub-node. */
  readonly pausedBefore?: string;
}

/** A node that finished before a pause; resuming keeps it. */
function finished(node: StepRun | undefined): node is StepRun & { readonly status: 'succeeded' | 'reused' } {
  return node?.status === 'succeeded' || node?.status === 'reused';
}

export class StackRunner {
  constructor(
    private readonly steps: Pick<StepRunner, 'run' | 'reuse'>,
    private readonly store: StackStore,
    private readonly events: EventPublisher,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public async run(request: StackRequest): Promise<StackResult> {
    const { stack, scope, order } = request;
    const runId = scope.runId;
    const path = stepPathCodec.format({ step: stack.id }, 'storage');
    const reusedStack = request.reused?.nodes.get(path);
    if (request.reused !== undefined && reusedStack !== undefined) {
      return this.reuseStack(request, request.reused, reusedStack);
    }
    if (request.dry === true) {
      return this.dryRun(request, path);
    }
    const resumedStack = request.resumed?.get(path);
    if (finished(resumedStack)) {
      return this.keepStack(request, resumedStack);
    }
    const started = this.now();
    const treatment = request.treatments?.of({ step: stack.id });
    const patchedFrom = treatment?.treatment === 'patch' ? treatment.previous?.run : undefined;
    const running: StepRun = {
      path, kind: 'stack', status: 'running', order, startedAt: resumedStack?.startedAt ?? started.toISOString(), outputs: {}, commits: {}, ...patchedFrom !== undefined ? { patchedFrom } : {},
    };
    await this.store.writeStepRun(runId, running);
    this.events.publish({ runId, type: 'StepStarted', path, kind: 'stack', ...patchedFrom !== undefined ? { patch: true as const } : {} });

    const list = await this.sliceList(request);
    if (!list.ok) {
      return { stepRun: await this.finish(runId, running, started, [], list.error), outputs: {}, warnings: [] };
    }
    const jobs = await this.plan(request, list.slices);
    const previous: SliceOutcome['outputs'][] = [];
    const runs: StepRun[] = [];
    // A resumed stack already warned about its dropped slices.
    const warnings: string[] = request.resumed === undefined ? this.dropped(request, list.slices) : [];
    let error: string | undefined;
    // The pipeline runner asked just before the stack, so the first sub-node that runs isn't asked again.
    const gate = { pause: request.pause, asked: true };
    const missing = await this.missingTarget(request, list.slices);
    if (missing !== undefined) {
      // Asked again before the first slice that runs, which is where the run now pauses.
      warnings.push(missing);
      gate.asked = false;
    }
    for (const job of jobs) {
      if (error !== undefined) {
        for (const node of job.nodes) {
          await this.store.writeStepRun(runId, { ...node, status: 'skipped' });
        }
        continue;
      }
      const reused = request.reused;
      const resumed = request.resumed;
      const outcome = resumed !== undefined && job.nodes.every(node => finished(resumed.get(node.path)))
        ? this.keepSlice(stack, job)
        : reused !== undefined && job.nodes.every(node => reused.nodes.has(node.path))
          ? await this.reuseSlice(request, reused, job, list.file, previous)
          : await this.runSlice(request, job, list.file, previous, gate);
      runs.push(...outcome.runs);
      warnings.push(...outcome.warnings ?? []);
      previous.push(outcome.outputs);
      if (outcome.pausedBefore !== undefined) {
        // Paused between nodes: the stack is pending again, and so is everything after the point.
        const pending: StepRun = { ...running, status: 'pending' };
        await this.store.writeStepRun(runId, pending);
        return { stepRun: pending, outputs: {}, warnings, pausedBefore: outcome.pausedBefore };
      }
      if (outcome.error !== undefined) {
        error = `slice ${stepPathCodec.sliceKey(job.position)}: ${outcome.error}`;
      }
    }
    return { stepRun: await this.finish(runId, running, started, runs, error), outputs: error === undefined ? aggregate(stack, previous) : {}, warnings };
  }

  /**
   * In a patch, the slice list as it is now is matched to the parent's by slice id (q2): a kept
   * slice's nodes are patched and a new one's run fresh (their treatments say so), and a dropped
   * one is left out with a warning. The order follows the new list.
   */
  private dropped({ stack, scope, treatments }: StackRequest, slices: readonly Slice[]): string[] {
    const had = treatments?.parentSlices(stack.id);
    if (had === undefined) {
      return [];
    }
    const now = new Set(slices.map(slice => slice.id));
    const parent = treatments?.of({ step: stack.id }).previous?.run;
    const path = stepPathCodec.format({ step: stack.id }, 'storage');
    const gone = had.filter(id => !now.has(id));
    const messages = [
      ...gone.map(id => `slice \`${id}\` of \`${stack.id}\` is no longer in the slice list, so its result${parent !== undefined ? ` from run ${parent}` : ''} is left out`),
      // Inherited extra context for a slice that is gone reaches no node, inside the stack or after it.
      ...(scope.extraContext ?? [])
        .filter(entry => entry.target?.step === stack.id && entry.target.slice !== undefined && gone.includes(entry.target.slice))
        .map(entry => `extra context from rerun ${entry.addedBy} for \`${entry.target === undefined ? stack.id : extraContextTargeting.format(entry.target)}\` is left out: slice \`${entry.target?.slice ?? ''}\` is no longer in the slice list of \`${stack.id}\``),
    ];
    for (const message of messages) {
      this.events.publish({ runId: scope.runId, type: 'Warning', path, message });
    }
    return messages;
  }

  /**
   * A pending target that names a slice this list doesn't have: warns, and has the run pause before
   * the stack's first slice that runs instead (the slice can't be found once the list exists).
   */
  private async missingTarget({ stack, scope, pause }: StackRequest, slices: readonly Slice[]): Promise<string | undefined> {
    const target = await pause?.target();
    if (pause === undefined || target === undefined || pauseTarget.locate(target, stack.id, slices) !== 'missing') {
      return undefined;
    }
    pause.missing(target);
    const message = `the slice list of \`${stack.id}\` has no slice \`${target}\` to pause after, so the run pauses before the stack's first slice`;
    this.events.publish({ runId: scope.runId, type: 'Warning', path: stepPathCodec.format({ step: stack.id }, 'storage'), message });
    return message;
  }

  /** Resuming after the stack: it finished before the pause, so its sub-nodes give its outputs as they are. */
  private async keepStack(request: StackRequest, stepRun: StepRun): Promise<StackResult> {
    const list = await this.sliceList(request);
    if (!list.ok) {
      throw new Error(`resuming after \`${request.stack.id}\`: ${list.error}`);
    }
    const previous = (await this.plan(request, list.slices)).map(job => this.keepSlice(request.stack, job).outputs);
    return { stepRun, outputs: aggregate(request.stack, previous), warnings: [], kept: true };
  }

  /** A slice that finished before the pause: its nodes stay as they are; those it executed count towards the stack's totals. */
  private keepSlice(stack: DeepReadonly<StackStep>, job: SliceJob): SliceOutcome {
    const outputs: Record<string, Readonly<Record<string, string>>> = {};
    for (const [j, sub] of stack.steps.entries()) {
      outputs[sub.id] = job.nodes[j]?.outputs ?? {};
    }
    return { outputs, runs: job.nodes.filter(node => node.status === 'succeeded') };
  }

  /** The point is after the stack: the stack node and every slice are reused, nothing runs. */
  private async reuseStack(request: StackRequest, reused: ReusedNodes, parent: StepRun): Promise<StackResult> {
    const runId = request.scope.runId;
    const copied = await this.store.copyNode(reused.parent, runId, parent.path) ?? parent;
    const from = copied.reusedFrom ?? reused.parent;
    const stepRun: StepRun = { ...copied, status: 'reused', order: request.order, reusedFrom: from };
    await this.store.writeStepRun(runId, stepRun);
    this.events.publish({ runId, type: 'StepReused', path: stepRun.path, from });
    const list = await this.sliceList(request);
    if (!list.ok) {
      throw new Error(`reusing \`${request.stack.id}\`: ${list.error}`);
    }
    const previous: SliceOutcome['outputs'][] = [];
    const warnings: string[] = [];
    for (const job of await this.plan(request, list.slices)) {
      const outcome = await this.reuseSlice(request, reused, job, list.file, previous);
      previous.push(outcome.outputs);
      warnings.push(...outcome.warnings ?? []);
    }
    return { stepRun, outputs: aggregate(request.stack, previous), warnings };
  }

  /**
   * The dry walk of a stack that runs again: its pending slice nodes are written, the slices whose
   * nodes are all reused are reused (with their warnings), and it stops at the first other slice.
   */
  private async dryRun(request: StackRequest, path: string): Promise<StackResult> {
    const pending: StepRun = { path, kind: 'stack', status: 'pending', order: request.order, outputs: {}, commits: {} };
    const list = await this.sliceList(request);
    if (!list.ok) {
      return { stepRun: pending, outputs: {}, warnings: [] };
    }
    const previous: SliceOutcome['outputs'][] = [];
    const warnings: string[] = [];
    const reused = request.reused;
    for (const job of await this.plan(request, list.slices)) {
      if (reused === undefined || !job.nodes.every(node => reused.nodes.has(node.path))) {
        break;
      }
      const outcome = await this.reuseSlice(request, reused, job, list.file, previous);
      previous.push(outcome.outputs);
      warnings.push(...outcome.warnings ?? []);
    }
    return { stepRun: pending, outputs: {}, warnings };
  }

  /** Reuses a slice before the rerun point: its branch was restored, and its nodes are copied from the parent. */
  private async reuseSlice(request: StackRequest, reused: ReusedNodes, job: SliceJob, slicesFile: string, previous: readonly SliceOutcome['outputs'][]): Promise<SliceOutcome> {
    const { stack, workspace, pipeline } = request;
    const sliceNode = { step: stack.id, slice: job.position };
    const branch = workspace.sliceBranch(sliceNode);
    const outputs: Record<string, Readonly<Record<string, string>>> = {};
    const warnings: string[] = [];
    let scope: ExecutionScope = { ...request.scope, nodeRepos: branch.repos, slice: { slice: job.slice, position: job.position, slices: job.list, branch: branch.branch, slicesFile, previous: [...previous] } };
    for (const [j, sub] of stack.steps.entries()) {
      const node = job.nodes[j];
      const parent = node === undefined ? undefined : reused.nodes.get(node.path);
      if (node === undefined || parent === undefined) {
        throw new Error(`slice ${stepPathCodec.sliceKey(job.position)}: no node \`${sub.id}\` to reuse`);
      }
      const result = await this.steps.reuse({
        step: sub, node: { ...sliceNode, subStep: sub.id }, scope, workspace, pipeline, order: node.order,
      }, parent, reused.parent);
      if (result.warning !== undefined) {
        warnings.push(result.warning);
      }
      outputs[sub.id] = result.stepRun.outputs;
      scope = withOutputs(scope, sub.id, result.stepRun.outputs);
    }
    return { outputs, runs: [], warnings };
  }

  /** Reads the slice list the `foreach` points at; the collector validated it when the slicer finished. */
  private async sliceList({ stack, scope }: StackRequest): Promise<{ ok: true; slices: readonly Slice[]; file: string } | { ok: false; error: string }> {
    const { step, output } = stack.foreach.slices;
    const file = scope.outputs[step]?.[output];
    if (typeof file !== 'string') {
      return { ok: false, error: `foreach: step \`${step}\` has no output \`${output}\`` };
    }
    const text = await this.store.readRunFile(scope.runId, file);
    let raw: unknown;
    try {
      raw = JSON.parse(text ?? '');
    } catch {
      return { ok: false, error: `foreach: \`${file}\` is missing or not valid JSON` };
    }
    const parsed = parseSliceList(raw);
    if (!parsed.ok) {
      return { ok: false, error: `foreach: invalid slice list: ${parsed.errors.map(e => e.message).join('; ')}` };
    }
    return { ok: true, slices: parsed.value.slices, file };
  }

  /** Writes a pending status for every slice × sub-step, so the whole tree is visible from the start. */
  private async plan({ stack, scope, order, resumed }: StackRequest, slices: readonly Slice[]): Promise<SliceJob[]> {
    const positions = stepPathCodec.positions(slices);
    const count = slices.length * stack.steps.length;
    const jobs: SliceJob[] = [];
    let k = 0;
    for (const [i, slice] of slices.entries()) {
      const position = positions[i] ?? { index: i + 1, total: slices.length, id: slice.id };
      const nodes: StepRun[] = [];
      for (const sub of stack.steps) {
        k++;
        const node: NodePath = { step: stack.id, slice: position, subStep: sub.id };
        const pending: StepRun = { path: stepPathCodec.format(node, 'storage'), kind: sub.kind, status: 'pending', order: order + k / (count + 1), outputs: {}, commits: {} };
        // Resuming: a node that finished before the pause stays as it is.
        const kept = resumed?.get(pending.path);
        if (finished(kept)) {
          nodes.push(kept);
          continue;
        }
        await this.store.writeStepRun(scope.runId, pending);
        nodes.push(pending);
      }
      jobs.push({ slice, position, list: slices, nodes });
    }
    return jobs;
  }

  /**
   * Opens the slice's branch and runs its sub-steps in order, stopping at the first failure, or
   * pausing before a sub-step when the gate says so. A slice that was paused half-way continues on
   * its open branch with the sub-steps that finished kept.
   */
  private async runSlice(
    request: StackRequest, job: SliceJob, slicesFile: string, previous: readonly SliceOutcome['outputs'][], gate: { readonly pause?: StackPause | undefined; asked: boolean },
  ): Promise<SliceOutcome> {
    const { stack, workspace, pipeline } = request;
    const runId = request.scope.runId;
    const sliceNode = { step: stack.id, slice: job.position };
    const path = stepPathCodec.format(sliceNode, 'storage');
    if (request.signal?.aborted === true) {
      // The run was cancelled before this slice started: don't open its branch, skip its nodes.
      for (const node of job.nodes) {
        await this.store.writeStepRun(runId, { ...node, status: 'skipped' });
      }
      return { outputs: {}, runs: [], error: 'cancelled' };
    }
    const resumed = request.resumed;
    const halfDone = resumed !== undefined && job.nodes.some(node => finished(resumed.get(node.path)));
    const first = job.nodes.find(node => !finished(resumed?.get(node.path)));
    if (first !== undefined && await this.pauses(gate)) {
      return { outputs: {}, runs: [], pausedBefore: first.path };
    }
    const started = this.now();
    if (!halfDone) {
      this.events.publish({ runId, type: 'SliceStarted', path, title: job.slice.title });
    }
    const outputs: Record<string, Readonly<Record<string, string>>> = {};
    const runs: StepRun[] = [];
    const warnings: string[] = [];
    let failure: string | undefined;
    try {
      const branch = halfDone ? workspace.sliceBranch(sliceNode) : await workspace.openSlice(sliceNode, job.slice.repos);
      // Sub-steps commit on the slice branch, and only in the repos the slice lists.
      const sliceWorkspace: NodeWorkspace = {
        commitStep: (node, policy) => workspace.commitStep(node, policy, branch.repos),
        replay: (node, ranges) => workspace.replay(node, this.sliceRanges(runId, node, ranges, branch.repos, warnings)),
        abortReplay: node => workspace.abortReplay(node),
      };
      let scope: ExecutionScope = { ...request.scope, nodeRepos: branch.repos, slice: { slice: job.slice, position: job.position, slices: job.list, branch: branch.branch, slicesFile, previous: [...previous] } };
      for (const [j, sub] of stack.steps.entries()) {
        const node = job.nodes[j];
        if (failure !== undefined) {
          if (node !== undefined) {
            await this.store.writeStepRun(runId, { ...node, status: 'skipped' });
          }
          continue;
        }
        const kept = node === undefined ? undefined : resumed?.get(node.path);
        if (finished(kept)) {
          if (kept.status === 'succeeded') {
            runs.push(kept);
          }
          outputs[sub.id] = kept.outputs;
          scope = withOutputs(scope, sub.id, kept.outputs);
          continue;
        }
        if (aborted(request.signal)) {
          // A cancel wins over a pending pause: skip the rest of the slice, don't pause before it.
          failure = 'cancelled';
          if (node !== undefined) {
            await this.store.writeStepRun(runId, { ...node, status: 'skipped' });
          }
          continue;
        }
        if (node !== undefined && node !== first && await this.pauses(gate)) {
          return { outputs, runs, warnings, pausedBefore: node.path };
        }
        const subNode = { ...sliceNode, subStep: sub.id };
        const treatment = request.treatments?.of(subNode);
        const stepRun = await this.steps.run({
          step: sub, node: subNode, scope, workspace: sliceWorkspace, pipeline, order: node?.order ?? request.order,
          ...request.signal !== undefined ? { signal: request.signal } : {},
          ...treatment !== undefined ? { treatment } : {},
        });
        runs.push(stepRun);
        if (stepRun.status !== 'succeeded') {
          failure = `${sub.id}: ${stepRun.error ?? 'the step failed'}`;
          continue;
        }
        request.pause?.finished(stepRun.path);
        outputs[sub.id] = stepRun.outputs;
        scope = withOutputs(scope, sub.id, stepRun.outputs);
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      const ran = new Set(runs.map(run => run.path));
      for (const node of job.nodes.filter(n => !ran.has(n.path))) {
        await this.store.writeStepRun(runId, { ...node, status: 'skipped' });
      }
    }
    if (failure !== undefined) {
      this.events.publish({ runId, type: 'SliceFailed', path, error: failure });
      return { outputs, runs, error: failure, warnings };
    }
    this.events.publish({ runId, type: 'SliceFinished', path, durationMs: this.now().getTime() - started.getTime() });
    request.pause?.finished(path);
    return { outputs, runs, warnings };
  }

  /** Whether to pause before the next sub-node that would run; the first one after the stack started is not asked. */
  private async pauses(gate: { readonly pause?: StackPause | undefined; asked: boolean }): Promise<boolean> {
    if (gate.asked) {
      gate.asked = false;
      return false;
    }
    return await gate.pause?.requested() === true;
  }

  /**
   * A patched sub-node replays its previous commits only in the repos the slice lists now; a range
   * in a repo the slice dropped is left out with a warning, since the node couldn't commit there.
   */
  private sliceRanges<Range>(runId: string, node: NodePath, ranges: Readonly<Record<string, Range>>, repos: readonly string[], warnings: string[]): Record<string, Range> {
    const kept: Record<string, Range> = {};
    const path = stepPathCodec.format(node, 'storage');
    for (const [repo, range] of Object.entries(ranges)) {
      if (repos.includes(repo)) {
        kept[repo] = range;
        continue;
      }
      const message = `\`${path}\` doesn't replay its previous commits in repo \`${repo}\`: the slice no longer lists that repo, so they are left out`;
      this.events.publish({ runId, type: 'Warning', path, message });
      warnings.push(message);
    }
    return kept;
  }

  /** Writes the stack's final state with its sub-nodes' totals, then publishes it (r8). */
  private async finish(runId: string, running: StepRun, started: Date, runs: readonly StepRun[], error: string | undefined): Promise<StepRun> {
    const finishedAt = this.now();
    const durationMs = finishedAt.getTime() - started.getTime();
    const costs = runs.filter(run => run.costUsd !== undefined);
    const tokened = runs.filter(run => run.tokens !== undefined);
    const final: StepRun = {
      ...running,
      status: error === undefined ? 'succeeded' : 'failed',
      finishedAt: finishedAt.toISOString(),
      durationMs,
      ...costs.length > 0 ? { costUsd: costs.reduce((sum, run) => sum + (run.costUsd ?? 0), 0) } : {},
      ...tokened.length > 0
        ? { tokens: { input: tokened.reduce((n, run) => n + (run.tokens?.input ?? 0), 0), output: tokened.reduce((n, run) => n + (run.tokens?.output ?? 0), 0) } }
        : {},
      ...error !== undefined ? { error } : {},
    };
    await this.store.writeStepRun(runId, final);
    if (error === undefined) {
      this.events.publish({ runId, type: 'StepFinished', path: final.path, durationMs, outputs: {}, ...final.costUsd !== undefined ? { costUsd: final.costUsd } : {} });
    } else {
      this.events.publish({ runId, type: 'StepFailed', path: final.path, error, durationMs });
    }
    return final;
  }
}

/** A stack's outputs after it: each sub-step output name → the list of its paths across slices. */
function aggregate(stack: DeepReadonly<StackStep>, slices: readonly SliceOutcome['outputs'][]): NodeOutputs {
  const lists: Record<string, string[]> = {};
  for (const slice of slices) {
    for (const sub of stack.steps) {
      for (const [name, path] of Object.entries(slice[sub.id] ?? {})) {
        (lists[name] ??= []).push(path);
      }
    }
  }
  return lists;
}

/** A function, not an inline check, so TypeScript doesn't narrow `aborted` across awaits. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
