/**
 * @mechanic rerun-planner
 * @responsibility Decide what a rerun reuses and where it starts.
 * @hides A service. Hides loading the parent, choosing current files vs the parent's snapshot, resolving `from` (step or step:slice) against both pipelines and the reused slice list, the structural checks (from exists in both, reused ids kept, parent reached the point, same repos), replaying the reused nodes' commits into the branch tips to restore, carrying the parent's input values with the overrides, the mode (only reforge is built so far), and binding the extra context (the parent's entries inherited, the new texts and files checked to exist inside the project; the new entries belong to the run being created). Fingerprints are compared later, by step-runner, as each node is reused.
 * @interface plan(rerun request) → the plan (with mode and extra context), the pipeline to use and the run's input values, or validation errors.
 * @dependsOn engine-config, extra-context, run-store, pipeline-loader, pipeline-schema, pipeline, step-path-codec, rerun-plan, run-request, run, step-run, refs, slice, validation-error, repo-binding, step-definition, step-path
 * @rejected Copying the parent run folder and deleting from the point on: it mutates history-shaped data by hand and can't compare fingerprints.
 */
import { isAbsolute, resolve } from 'node:path';
import type { FileSystem } from '../config/engine-config.js';
import type { PipelineLoader } from '../loader/pipeline-loader.js';
import type { DeepReadonly, Pipeline } from '../pipeline/pipeline.js';
import type { BoundExtraContext } from '../run/extra-context.js';
import type { RepoRestore, RestorePoint, RestoredSlice } from '../run/refs.js';
import type { RerunRequest } from '../run/run-request.js';
import type { Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import { parseSliceList } from '../schema/pipeline-schema.js';
import type { Slice, StackStep } from '../schema/pipeline-schema.js';
import type { RunStore } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { NodePath } from '../step-path/step-path.js';
import type { Checked, ValidationError, ValidationErrorCode } from '../validation/validation-error.js';
import type { RerunPlan } from './rerun-plan.js';

/** The part of run-store the planner reads. */
export type PlannerStore = Pick<RunStore, 'readRun' | 'readStepRuns' | 'readRefs' | 'readRunFile' | 'snapshotDir'>;

/** What a rerun needs before its run is created. */
export interface PlannedRerun {
  readonly plan: RerunPlan;
  readonly pipeline: Pipeline;
  /** The folder the pipeline's referenced files resolve against: the project root, or the parent's snapshot. */
  readonly pipelineRoot: string;
  /** The pipeline file to record in the new run. */
  readonly pipelineFile: string;
  /** Input values in request form: the parent's (file inputs as its copies) with the overrides. */
  readonly inputs: Readonly<Record<string, string>>;
  /** For file inputs carried from the parent: the original source, by input name. */
  readonly origins: Readonly<Record<string, string>>;
}

const REACHED = new Set(['succeeded', 'reused']);

export class RerunPlanner {
  constructor(
    private readonly store: PlannerStore,
    private readonly loader: Pick<PipelineLoader, 'load'>,
    private readonly projectRoot: string,
    private readonly fileSystem: Pick<FileSystem, 'exists'>,
  ) {}

  public async plan(request: RerunRequest): Promise<Checked<PlannedRerun>> {
    let parent: Run | undefined;
    try {
      parent = await this.store.readRun(request.parent);
    } catch (error) {
      return fail('unknown-run', 'parent', error instanceof Error ? error.message : String(error));
    }
    if (parent === undefined) {
      return fail('unknown-run', 'parent', `there is no run \`${request.parent}\``);
    }
    const from = stepPathCodec.format(request.from, 'user');
    if (request.from.subStep !== undefined) {
      return fail('invalid-step-path', 'from', `\`${from}\`: rerun from a step or a slice (\`<step>[:<slice>]\`), not from a sub-step`);
    }
    if (request.mode === 'patch') {
      return fail('invalid-value', 'mode', 'patch mode is not available yet; rerun as a reforge (the default)');
    }
    const extraContext = await this.bindExtraContext(request, parent);
    if (!extraContext.ok) {
      return extraContext;
    }
    if (request.snapshot === true && request.pipeline !== undefined) {
      return fail('invalid-value', 'pipeline', '`snapshot` and `pipeline` exclude each other: the snapshot is the parent\'s pipeline');
    }

    const pipelineRoot = request.snapshot === true ? this.store.snapshotDir(parent.id) : this.projectRoot;
    const loaded = await this.loader.load(request.snapshot === true ? 'pipeline.yaml' : request.pipeline ?? parent.pipelineFile, pipelineRoot);
    if (!loaded.ok) {
      return loaded;
    }
    const pipeline = loaded.value;
    const nodes = await this.store.readStepRuns(parent.id);
    const errors: ValidationError[] = [...this.checkRepos(pipeline, parent)];

    const index = pipeline.steps.findIndex(step => step.id === request.from.step);
    const topLevel = nodes.filter(node => {
      const parsed = stepPathCodec.parseStorage(node.path);
      return parsed.ok && parsed.value.slice === undefined;
    });
    if (index < 0) {
      errors.push(error('unknown-step', 'from', `\`${request.from.step}\` is not a top-level step of ${pipeline.name}`));
    }
    if (!topLevel.some(node => node.path === request.from.step)) {
      errors.push(error('unknown-step', 'from', `run ${parent.id} has no step \`${request.from.step}\``));
    }
    if (request.to !== undefined) {
      const to = pipeline.steps.findIndex(step => step.id === request.to);
      if (to < 0) {
        errors.push(error('unknown-step', 'to', `\`${request.to}\` is not a top-level step of ${pipeline.name}`));
      } else if (index >= 0 && to < index) {
        errors.push(error('invalid-value', 'to', `\`${request.to}\` comes before the rerun point \`${request.from.step}\``));
      }
    }
    if (errors.length > 0 || index < 0) {
      return { ok: false, errors };
    }

    // Reused top-level steps keep their ids, kinds and order.
    for (const [k, step] of pipeline.steps.slice(0, index).entries()) {
      const old = topLevel[k];
      if (old?.path !== step.id || old.kind !== step.kind) {
        const was = old === undefined ? 'nothing' : `${old.kind} step \`${old.path}\``;
        errors.push(error('changed-step', `steps[${k}]`, `reused step ${k + 1} is ${step.kind} step \`${step.id}\` now but was ${was} in run ${parent.id}`));
      }
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }

    const start = await this.start(pipeline, index, request, parent, nodes);
    if (!start.ok) {
      return start;
    }
    const reused = reusedNodes(pipeline, index, start.value, nodes);
    errors.push(...checkSubSteps(pipeline, index, start.value, reused, parent.id), ...checkReached(reused, parent.id));
    if (errors.length > 0) {
      return { ok: false, errors };
    }

    const refs = await this.store.readRefs(parent.id);
    const inputs: Record<string, string> = {};
    const origins: Record<string, string> = {};
    for (const [name, value] of Object.entries(parent.inputs)) {
      if (value.type === 'text') {
        inputs[name] = value.value;
      } else {
        inputs[name] = value.path;
        origins[name] = value.source;
      }
    }
    for (const [name, value] of Object.entries(request.inputs ?? {})) {
      inputs[name] = value;
      delete origins[name];
    }
    const plan: RerunPlan = {
      parent,
      from,
      start: start.value,
      reused: new Map(reused.map(node => [node.path, node])),
      restore: restorePoint(parent, reused, slice => Object.keys(parent.repos).filter(repo => refs?.[repo]?.slices[slice] !== undefined)),
      repos: Object.values(parent.repos).map(({ name, path, base, baseSha }) => ({ name, path, base, baseSha })),
      snapshot: request.snapshot === true,
      mode: request.mode ?? 'reforge',
      extraContext: extraContext.value,
    };
    return { ok: true, value: { plan, pipeline, pipelineRoot, pipelineFile: request.snapshot === true ? parent.pipelineFile : pipeline.sourceFile, inputs, origins } };
  }

  /**
   * The parent's entries, inherited as they are (a file is copied from the parent's copy), then
   * the request's texts and files. A new file is a relative path inside the project that exists.
   */
  private async bindExtraContext(request: RerunRequest, parent: Run): Promise<Checked<BoundExtraContext[]>> {
    const inherited = parent.extraContext.map((entry): BoundExtraContext => entry.kind === 'text'
      ? { kind: 'text', addedBy: entry.addedBy, note: entry.note }
      : { kind: 'file', addedBy: entry.addedBy, source: entry.source, from: entry.path });
    const errors: ValidationError[] = [];
    const added: BoundExtraContext[] = [];
    for (const [k, note] of (request.extraContext?.texts ?? []).entries()) {
      if (note.trim() === '') {
        errors.push(error('invalid-value', `extraContext.texts[${k}]`, 'an extra context text is empty'));
      } else {
        added.push({ kind: 'text', note });
      }
    }
    for (const [k, file] of (request.extraContext?.files ?? []).entries()) {
      const path = `extraContext.files[${k}]`;
      if (isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
        errors.push(error('file-outside-project', path, `file \`${file}\` must be a relative path inside the project root (no absolute path, no \`..\`)`));
        continue;
      }
      const source = resolve(this.projectRoot, file);
      if (!await this.fileSystem.exists(source)) {
        errors.push(error('file-not-found', path, `file \`${file}\` does not exist (paths resolve against the project root)`));
        continue;
      }
      added.push({ kind: 'file', source, from: source });
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, value: [...inherited, ...added] };
  }

  /** The new pipeline's repos must be the parent's: same names (the paths come from the parent). */
  private checkRepos(pipeline: Pipeline, parent: Run): ValidationError[] {
    const declared = Object.values(pipeline.inputs).filter(input => input.type === 'git').map(input => input.name).sort();
    const had = Object.keys(parent.repos).sort();
    if (declared.join(',') === had.join(',')) {
      return [];
    }
    return [error('repo-mismatch', 'inputs', `a rerun uses the parent's repos (${had.join(', ') || 'none'}), but the pipeline declares ${declared.join(', ') || 'none'}`)];
  }

  /** Resolves the start node; with a slice, against the slice list the parent's slicer made (which is reused). */
  private async start(pipeline: Pipeline, index: number, request: RerunRequest, parent: Run, nodes: readonly StepRun[]): Promise<Checked<NodePath>> {
    const step = pipeline.steps[index];
    const from = stepPathCodec.format(request.from, 'user');
    if (request.from.slice === undefined || step === undefined) {
      return { ok: true, value: { step: request.from.step } };
    }
    if (step.kind !== 'stack') {
      return fail('invalid-step-path', 'from', `\`${from}\`: only a stack step has slices, and \`${step.id}\` is a ${step.kind} step`);
    }
    const slices = await this.sliceList(step, parent, nodes);
    if (!slices.ok) {
      return slices;
    }
    const resolved = stepPathCodec.resolve(request.from, slices.value);
    return resolved.ok ? resolved : { ok: false, errors: resolved.errors.map(e => ({ ...e, path: 'from', message: `\`${from}\`: ${e.message}` })) };
  }

  private async sliceList(stack: DeepReadonly<StackStep>, parent: Run, nodes: readonly StepRun[]): Promise<Checked<readonly Slice[]>> {
    const { step, output } = stack.foreach.slices;
    const file = nodes.find(node => node.path === step)?.outputs[output];
    const text = file === undefined ? undefined : await this.store.readRunFile(parent.id, file);
    let raw: unknown;
    try {
      raw = JSON.parse(text ?? '');
    } catch {
      return fail('parent-not-reached', 'from', `run ${parent.id} has no slice list from \`${step}\` (output \`${output}\`)`);
    }
    const parsed = parseSliceList(raw);
    return parsed.ok ? { ok: true, value: parsed.value.slices } : fail('parent-not-reached', 'from', `run ${parent.id} has an invalid slice list from \`${step}\``);
  }
}

/** The parent's nodes before the point: whole top-level steps (a stack with all its nodes), then the start stack's earlier slices. */
function reusedNodes(pipeline: Pipeline, index: number, start: NodePath, nodes: readonly StepRun[]): StepRun[] {
  const before = new Set(pipeline.steps.slice(0, index).map(step => step.id));
  return nodes.filter(node => {
    const parsed = stepPathCodec.parseStorage(node.path);
    if (!parsed.ok) {
      return false;
    }
    const { step, slice } = parsed.value;
    if (before.has(step)) {
      return true;
    }
    return step === start.step && slice !== undefined && start.slice !== undefined && slice.index < start.slice.index;
  });
}

/** Every reused slice must have exactly the sub-steps its stack has now, in order. */
function checkSubSteps(pipeline: Pipeline, index: number, start: NodePath, reused: readonly StepRun[], parentId: string): ValidationError[] {
  const errors: ValidationError[] = [];
  const stacks = pipeline.steps.slice(0, index + 1).filter((step): step is DeepReadonly<StackStep> => step.kind === 'stack');
  for (const stack of stacks) {
    const bySlice = new Map<string, string[]>();
    for (const node of reused) {
      const parsed = stepPathCodec.parseStorage(node.path);
      if (parsed.ok && parsed.value.step === stack.id && parsed.value.slice !== undefined && parsed.value.subStep !== undefined) {
        const key = stepPathCodec.sliceKey(parsed.value.slice);
        bySlice.set(key, [...bySlice.get(key) ?? [], parsed.value.subStep]);
      }
    }
    const wanted = stack.steps.map(sub => sub.id);
    for (const [key, had] of bySlice) {
      if (had.join(',') !== wanted.join(',')) {
        errors.push(error('changed-step', `steps[${pipeline.steps.indexOf(stack)}].steps`, `reused slice ${stack.id}/${key} had sub-steps ${had.join(', ')} in run ${parentId}; the stack now has ${wanted.join(', ')}`));
      }
    }
    // Slices before the point must have run in the parent.
    if (stack.id === start.step && start.slice !== undefined) {
      const expected = start.slice.index - 1;
      if (bySlice.size < expected) {
        errors.push(error('parent-not-reached', 'from', `run ${parentId} ran ${bySlice.size} of the ${expected} slices before ${stepPathCodec.format({ step: stack.id, slice: start.slice }, 'user')}`));
      }
    }
  }
  return errors;
}

/** Every reused node must have succeeded in the parent (or been reused there). */
function checkReached(reused: readonly StepRun[], parentId: string): ValidationError[] {
  const failed = reused.filter(node => !REACHED.has(node.status));
  if (failed.length === 0) {
    return [];
  }
  return [error('parent-not-reached', 'from', `run ${parentId} did not reach the point: ${failed.map(node => `${node.path} is ${node.status}`).join(', ')}`)];
}

/**
 * Replays the reused nodes' commits from each repo's base commit: a top-level node moves the
 * repo's head, a slice opens its branch at the head in the repos it applied to, and its sub-nodes
 * move it. The result is each repo's run branch SHA and slice branches at the point.
 */
function restorePoint(parent: Run, reused: readonly StepRun[], appliesTo: (sliceKey: string) => string[]): RestorePoint {
  const repos = new Map<string, { sha: string; slices: RestoredSlice[] }>(
    Object.values(parent.repos).map(repo => [repo.name, { sha: repo.baseSha, slices: [] }]),
  );
  const opened = new Set<string>();
  for (const node of reused) {
    const parsed = stepPathCodec.parseStorage(node.path);
    if (!parsed.ok) {
      continue;
    }
    const { step, slice } = parsed.value;
    if (slice !== undefined) {
      const key = stepPathCodec.sliceKey(slice);
      if (!opened.has(key)) {
        opened.add(key);
        for (const repo of appliesTo(key)) {
          const state = repos.get(repo);
          state?.slices.push({ key, path: stepPathCodec.format({ step, slice }, 'storage'), sha: headSha(state) });
        }
      }
    }
    for (const [repo, sha] of Object.entries(node.commits)) {
      const state = repos.get(repo);
      if (state === undefined) {
        continue;
      }
      const top = state.slices.at(-1);
      if (top === undefined) {
        state.sha = sha;
      } else {
        state.slices[state.slices.length - 1] = { ...top, sha };
      }
    }
  }
  return Object.fromEntries([...repos].map(([name, state]): [string, RepoRestore] => [name, state]));
}

function headSha(state: { sha: string; slices: readonly RestoredSlice[] }): string {
  return state.slices.at(-1)?.sha ?? state.sha;
}

function error(code: ValidationErrorCode, path: string, message: string): ValidationError {
  return { code, path, message };
}

function fail<T>(code: ValidationErrorCode, path: string, message: string): Checked<T> {
  return { ok: false, errors: [error(code, path, message)] };
}
