/**
 * @mechanic rerun-planner
 * @responsibility Decide what a rerun reuses and where it starts.
 * @hides A service. Hides loading the parent, choosing current files vs the parent's snapshot vs a folder laid out like one (`pipelineDir`), resolving `from` (step or step:slice) against both pipelines and the reused slice list, the structural checks (from exists in both, reused ids kept, parent reached the point, same repos), replaying the reused nodes' commits into the branch tips to restore, carrying the parent's input values with the overrides, the mode, the treatment of each node from the point (run in a reforge; in a patch, patch when the parent has a succeeded result for it, else fresh) with its previous result (outputs, its own commit range per repo derived from the recorded SHAs by walking the parent's branches, and fingerprint), keyed by slice id so a changed slice list still finds it, and binding the extra context (the parent's entries inherited with their targets, the new texts and files checked to exist inside the project; each new target parsed from user form, resolved to its canonical form with the slice id, and checked: it must exist in the pipeline used and the known slice list, must not be a command node, and must contain or lie between `from` and `to` (via extra-context-targeting), else a validation error on that entry; inherited targets that match nothing become warnings; the new entries belong to the run being created; a patch must add at least one, targeted or not). Fingerprints are compared later, by step-runner, as each node is reused.
 * @interface plan(rerun request) → the plan (with mode, extra context, treatments, previous results and the checked pause target), the pipeline to use and the run's input values, or validation errors (a `pauseAfter` before the point, after `to` or unknown is one of them, checked through pause-target against the point, `to` and the reused slice list when it is reused); resumeTreatments(paused rerun, its nodes) → the treatments it resumes with.
 * @dependsOn engine-config, extra-context, extra-context-targeting, run-store, pipeline-loader, pipeline-schema, pipeline, step-path-codec, rerun-plan, run-request, run, step-run, refs, slice, validation-error, repo-binding, step-definition, step-path, pause-target
 * @rejected Copying the parent run folder and deleting from the point on: it mutates history-shaped data by hand and can't compare fingerprints.
 */
import { isAbsolute, resolve } from 'node:path';
import type { FileSystem } from '../config/engine-config.js';
import type { PipelineLoader } from '../loader/pipeline-loader.js';
import type { DeepReadonly, Pipeline } from '../pipeline/pipeline.js';
import { extraContextTargeting } from '../context/extra-context-targeting.js';
import type { BoundExtraContext, ExtraContextTarget } from '../run/extra-context.js';
import type { CommitRange, RepoRestore, RestorePoint, RestoredSlice } from '../run/refs.js';
import type { RerunRequest } from '../run/run-request.js';
import type { Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import { parseSliceList } from '../schema/pipeline-schema.js';
import type { Slice, StackStep } from '../schema/pipeline-schema.js';
import type { RunStore } from '../store/run-store.js';
import { SNAPSHOT_PIPELINE_FILE } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { NodePath } from '../step-path/step-path.js';
import type { Checked, ValidationError, ValidationErrorCode } from '../validation/validation-error.js';
import { pauseTarget } from '../runner/pause-target.js';
import { NodeTreatments } from './rerun-plan.js';
import type { PreviousResult, RerunPlan } from './rerun-plan.js';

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

/** A new entry's target, still in user form: the index of its entry and its request path. */
interface PendingTarget {
  readonly entry: number;
  readonly target: string;
  readonly path: string;
}

interface BoundEntries {
  readonly entries: readonly BoundExtraContext[];
  readonly pending: readonly PendingTarget[];
}

interface TargetCheck {
  readonly pipeline: Pipeline;
  readonly parent: Run;
  readonly nodes: readonly StepRun[];
  readonly start: NodePath;
  readonly to: string | undefined;
}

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
    const extraContext = await this.bindExtraContext(request, parent);
    if (!extraContext.ok) {
      return extraContext;
    }
    if (request.mode === 'patch' && !extraContext.value.entries.some(entry => entry.addedBy === undefined)) {
      return fail('invalid-value', 'extraContext', 'a patch needs extra context: say what to change with a text or a file');
    }
    if (request.snapshot === true && request.pipeline !== undefined) {
      return fail('invalid-value', 'pipeline', '`snapshot` and `pipeline` exclude each other: the snapshot is the parent\'s pipeline');
    }

    if (request.pipelineDir !== undefined && (request.snapshot === true || request.pipeline !== undefined)) {
      return fail('invalid-value', 'pipelineDir', '`pipelineDir` excludes `snapshot` and `pipeline`: the folder holds the pipeline');
    }
    const dir = request.pipelineDir;
    if (dir !== undefined && (dir.trim() === '' || isAbsolute(dir) || dir.split(/[\\/]/).includes('..'))) {
      return fail('file-outside-project', 'pipelineDir', `folder \`${dir}\` must be a relative path inside the project root (no absolute path, no \`..\`)`);
    }
    const pipelineRoot = request.snapshot === true ? this.store.snapshotDir(parent.id) : dir !== undefined ? resolve(this.projectRoot, dir) : this.projectRoot;
    const folder = request.snapshot === true || dir !== undefined;
    const loaded = await this.loader.load(folder ? SNAPSHOT_PIPELINE_FILE : request.pipeline ?? parent.pipelineFile, pipelineRoot);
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

    const pauseAfter = await this.checkPauseAfter(request, pipeline, start.value, parent, nodes);
    if (!pauseAfter.ok) {
      return pauseAfter;
    }

    const targeted = await this.target(extraContext.value, { pipeline, parent, nodes, start: start.value, to: request.to });
    if (!targeted.ok) {
      return targeted;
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
    const appliesTo = (slice: string): string[] => Object.keys(parent.repos).filter(repo => refs?.[repo]?.slices[slice] !== undefined);
    const mode = request.mode ?? 'reforge';
    const plan: RerunPlan = {
      parent,
      from,
      start: start.value,
      reused: new Map(reused.map(node => [node.path, node])),
      restore: new BranchWalk(parent, appliesTo).walk(reused).restorePoint(),
      repos: Object.values(parent.repos).map(({ name, path, base, baseSha }) => ({ name, path, base, baseSha })),
      snapshot: request.snapshot === true,
      mode,
      extraContext: targeted.value.entries,
      warnings: targeted.value.warnings,
      treatments: mode === 'patch' ? treatments(parent, nodes, new Set(reused.map(node => node.path)), appliesTo) : new NodeTreatments(mode),
      ...pauseAfter.value !== undefined ? { pauseAfter: pauseAfter.value } : {},
    };
    return { ok: true, value: { plan, pipeline, pipelineRoot, pipelineFile: request.snapshot === true ? parent.pipelineFile : pipeline.sourceFile, inputs, origins } };
  }

  /**
   * The treatments a paused rerun resumes with: a patch's previous results from its parent, as
   * `plan` gave them (the nodes this run reused are not among them); a reforge runs every node.
   */
  public async resumeTreatments(run: Run, nodes: readonly StepRun[]): Promise<NodeTreatments | undefined> {
    if (run.parent === undefined || run.mode === undefined) {
      return undefined;
    }
    if (run.mode !== 'patch') {
      return new NodeTreatments(run.mode);
    }
    const parent = await this.store.readRun(run.parent);
    if (parent === undefined) {
      throw new Error(`the parent run ${run.parent} is gone, so the patch can't go on`);
    }
    const refs = await this.store.readRefs(parent.id);
    const appliesTo = (slice: string): string[] => Object.keys(parent.repos).filter(repo => refs?.[repo]?.slices[slice] !== undefined);
    const reused = new Set(nodes.filter(node => node.status === 'reused').map(node => node.path));
    return treatments(parent, await this.store.readStepRuns(parent.id), reused, appliesTo);
  }

  /**
   * The parent's entries, inherited as they are (a file is copied from the parent's copy, targets
   * kept), then the request's texts and files. A new file is a relative path inside the project
   * that exists. New targets are only collected here, in user form; `target` checks them once the
   * pipeline and the point are known.
   */
  private async bindExtraContext(request: RerunRequest, parent: Run): Promise<Checked<BoundEntries>> {
    const inherited = parent.extraContext.map((entry): BoundExtraContext => {
      const target = entry.target !== undefined ? { target: entry.target } : {};
      return entry.kind === 'text'
        ? { kind: 'text', addedBy: entry.addedBy, note: entry.note, ...target }
        : { kind: 'file', addedBy: entry.addedBy, source: entry.source, from: entry.path, ...target };
    });
    const errors: ValidationError[] = [];
    const entries: BoundExtraContext[] = [...inherited];
    const pending: PendingTarget[] = [];
    const want = (target: string | undefined, path: string): void => {
      if (target !== undefined) {
        pending.push({ entry: entries.length - 1, target, path: `${path}.target` });
      }
    };
    for (const [k, given] of (request.extraContext?.texts ?? []).entries()) {
      const note = typeof given === 'string' ? given : given.text;
      if (note.trim() === '') {
        errors.push(error('invalid-value', `extraContext.texts[${k}]`, 'an extra context text is empty'));
      } else {
        entries.push({ kind: 'text', note });
        want(typeof given === 'string' ? undefined : given.target, `extraContext.texts[${k}]`);
      }
    }
    for (const [k, given] of (request.extraContext?.files ?? []).entries()) {
      const path = `extraContext.files[${k}]`;
      const file = typeof given === 'string' ? given : given.path;
      if (isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
        errors.push(error('file-outside-project', path, `file \`${file}\` must be a relative path inside the project root (no absolute path, no \`..\`)`));
        continue;
      }
      const source = resolve(this.projectRoot, file);
      if (!await this.fileSystem.exists(source)) {
        errors.push(error('file-not-found', path, `file \`${file}\` does not exist (paths resolve against the project root)`));
        continue;
      }
      entries.push({ kind: 'file', source: typeof given === 'string' ? source : given.source ?? source, from: source });
      want(typeof given === 'string' ? undefined : given.target, path);
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { entries, pending } };
  }

  /**
   * Resolves each new target to its canonical form (slice by id) and checks it: it names a node,
   * slice or stack step of the pipeline used and the parent's slice lists, not a command node,
   * and it runs again in this rerun (contains or lies between \`from\` and \`to\`). A slice (or a
   * slice's sub-step) of a stack whose slicer runs again is refused: its list is regenerated. Inherited
   * targets are not checked; one that matches nothing becomes a warning (it is left out).
   */
  private async target(bound: BoundEntries, at: TargetCheck): Promise<Checked<{ entries: BoundExtraContext[]; warnings: string[] }>> {
    const { pipeline, parent, nodes, start, to } = at;
    const slices = new Map<string, readonly Slice[]>();
    for (const step of pipeline.steps) {
      if (step.kind === 'stack') {
        const list = await this.sliceList(step, parent, nodes);
        if (list.ok) {
          slices.set(step.id, list.value);
        }
      }
    }
    const order = extraContextTargeting.order(pipeline, slices);
    const entries = [...bound.entries];
    const errors: ValidationError[] = [];
    const point = extraContextTargeting.address(start);
    // A stack whose slicer runs again gets a new slice list: a slice of the parent's may vanish or move.
    const startIndex = pipeline.steps.findIndex(step => step.id === start.step);
    const regenerated = new Map<string, string>();
    for (const step of pipeline.steps) {
      if (step.kind === 'stack' && pipeline.steps.findIndex(s => s.id === step.foreach.slices.step) >= startIndex) {
        regenerated.set(step.id, step.foreach.slices.step);
      }
    }
    for (const { entry, target: text, path } of bound.pending) {
      const parsed = stepPathCodec.parse(text);
      if (!parsed.ok) {
        errors.push(...parsed.errors.map(e => ({ ...e, path })));
        continue;
      }
      const slicer = regenerated.get(parsed.value.step);
      if (slicer !== undefined && parsed.value.slice !== undefined) {
        errors.push(error('invalid-value', path, `\`${text}\` names a slice of \`${parsed.value.step}\`, but \`${slicer}\` runs again in this rerun and writes a new slice list, so that slice may not exist or may be another one; target the stack \`${parsed.value.step}\` or the whole run, or rerun from after \`${slicer}\``));
        continue;
      }
      const list = slices.get(parsed.value.step);
      const selector = parsed.value.slice;
      let slice: string | undefined;
      if (selector !== undefined && 'index' in selector) {
        slice = list?.[selector.index - 1]?.id;
        if (slice === undefined) {
          errors.push(error('unknown-slice', path, `\`${text}\`: ${list === undefined ? `no slice list for \`${parsed.value.step}\` in run ${parent.id}` : `no slice ${selector.index} in a list of ${list.length}`}`));
          continue;
        }
      } else {
        slice = selector?.id;
      }
      const target: ExtraContextTarget = { step: parsed.value.step, ...slice !== undefined ? { slice } : {}, ...parsed.value.subStep !== undefined ? { subStep: parsed.value.subStep } : {} };
      const kind = order.kindOf(target);
      if (kind === undefined) {
        errors.push(error('unknown-step', path, `\`${text}\` is no step, slice or sub-step of ${pipeline.name}${list !== undefined ? ` with the slices of run ${parent.id}` : ''}`));
        continue;
      }
      if (kind === 'command') {
        errors.push(error('invalid-value', path, `\`${text}\` is a command step: extra context only reaches agent steps`));
        continue;
      }
      if (extraContextTargeting.place(target, point, order) === 'before') {
        errors.push(error('invalid-value', path, `\`${text}\` comes before the rerun point \`${stepPathCodec.format(start, 'user')}\`, so it is reused and won't run again; rerun from it or earlier`));
        continue;
      }
      if (to !== undefined && extraContextTargeting.place(target, { step: to }, order) === 'after') {
        errors.push(error('invalid-value', path, `\`${text}\` comes after \`to\` (\`${to}\`), so it won't run in this rerun`));
        continue;
      }
      const old = entries[entry];
      if (old !== undefined) {
        entries[entry] = { ...old, target };
      }
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    const warnings = entries
      .filter(entry => entry.addedBy !== undefined && entry.target !== undefined && !order.exists(entry.target))
      .map(entry => unmatchedWarning(entry, pipeline.name));
    return { ok: true, value: { entries, warnings } };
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

  /**
   * The request's `pauseAfter` through pause-target, against the point, `to` and, for a point in a
   * stack, the slice list the rerun reuses.
   */
  private async checkPauseAfter(request: RerunRequest, pipeline: Pipeline, start: NodePath, parent: Run, nodes: readonly StepRun[]): Promise<Checked<string | undefined>> {
    if (request.pauseAfter === undefined) {
      return { ok: true, value: undefined };
    }
    const stack = pipeline.steps.find(step => step.id === start.step);
    let slices: { stack: string; list: readonly Slice[] } | undefined;
    if (start.slice !== undefined && stack?.kind === 'stack') {
      const list = await this.sliceList(stack, parent, nodes);
      if (!list.ok) {
        return list;
      }
      slices = { stack: stack.id, list: list.value };
    }
    return pauseTarget.check(request.pauseAfter, pipeline, {
      from: start, ...request.to !== undefined ? { to: request.to } : {}, ...slices !== undefined ? { slices } : {},
    });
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
 * Walks a parent's nodes in run order and follows each repo's branches: a top-level node moves
 * the repo's head, a slice opens its branch at the head in the repos it applied to, and its
 * sub-nodes move it. It records the head each node started from, so a node's own commits are the
 * range from there to its recorded SHA.
 */
class BranchWalk {
  private readonly repos: Map<string, { sha: string; slices: RestoredSlice[] }>;
  private readonly opened = new Set<string>();
  private readonly ranges = new Map<string, Record<string, CommitRange>>();

  constructor(parent: Run, private readonly appliesTo: (sliceKey: string) => string[]) {
    this.repos = new Map(Object.values(parent.repos).map(repo => [repo.name, { sha: repo.baseSha, slices: [] }]));
  }

  public walk(nodes: readonly StepRun[]): this {
    for (const node of nodes) {
      const parsed = stepPathCodec.parseStorage(node.path);
      if (!parsed.ok) {
        continue;
      }
      const { step, slice } = parsed.value;
      if (slice !== undefined) {
        this.open(step, slice);
      }
      const range: Record<string, CommitRange> = {};
      for (const [repo, sha] of Object.entries(node.commits)) {
        const state = this.repos.get(repo);
        if (state === undefined) {
          continue;
        }
        const top = state.slices.at(-1);
        const from = top?.sha ?? state.sha;
        if (from !== sha) {
          range[repo] = { from, to: sha };
        }
        if (top === undefined) {
          state.sha = sha;
        } else {
          state.slices[state.slices.length - 1] = { ...top, sha };
        }
      }
      this.ranges.set(node.path, range);
    }
    return this;
  }

  /** Each repo's run branch SHA and slice branches after the walked nodes. */
  public restorePoint(): RestorePoint {
    return Object.fromEntries([...this.repos].map(([name, state]): [string, RepoRestore] => [name, { sha: state.sha, slices: [...state.slices] }]));
  }

  /** A walked node's own commit range per repo it committed in. */
  public rangesOf(path: string): Readonly<Record<string, CommitRange>> {
    return this.ranges.get(path) ?? {};
  }

  private open(step: string, slice: NonNullable<NodePath['slice']>): void {
    const key = stepPathCodec.sliceKey(slice);
    if (this.opened.has(key)) {
      return;
    }
    this.opened.add(key);
    for (const repo of this.appliesTo(key)) {
      const state = this.repos.get(repo);
      state?.slices.push({ key, path: stepPathCodec.format({ step, slice }, 'storage'), sha: state.slices.at(-1)?.sha ?? state.sha });
    }
  }
}

/**
 * A patch's treatments: every parent node from the point that succeeded (or was reused there)
 * has a previous result, keyed by step, slice id and sub-step; the parent's slice ids per stack
 * let stack-runner tell kept, new and dropped slices apart.
 */
function treatments(parent: Run, nodes: readonly StepRun[], reused: ReadonlySet<string>, appliesTo: (sliceKey: string) => string[]): NodeTreatments {
  const walk = new BranchWalk(parent, appliesTo).walk(nodes);
  const previous = new Map<string, PreviousResult>();
  const slices = new Map<string, string[]>();
  for (const node of nodes) {
    const parsed = stepPathCodec.parseStorage(node.path);
    if (!parsed.ok) {
      continue;
    }
    const { step, slice } = parsed.value;
    if (slice !== undefined) {
      const ids = slices.get(step) ?? [];
      if (!ids.includes(slice.id)) {
        slices.set(step, [...ids, slice.id]);
      }
    }
    if (reused.has(node.path) || !REACHED.has(node.status)) {
      continue;
    }
    previous.set(NodeTreatments.key(parsed.value), {
      run: parent.id,
      path: node.path,
      outputs: node.outputs,
      commits: walk.rangesOf(node.path),
      ...node.fingerprint !== undefined ? { fingerprint: node.fingerprint } : {},
    });
  }
  return new NodeTreatments('patch', previous, slices);
}

/** The warning for an inherited entry whose target matches nothing in this run. */
export function unmatchedWarning(entry: Pick<BoundExtraContext, 'addedBy' | 'target'>, pipeline: string): string {
  const target = entry.target !== undefined ? extraContextTargeting.format(entry.target) : '';
  return `extra context from rerun ${entry.addedBy ?? '?'} for \`${target}\` matches nothing in ${pipeline}; it is left out`;
}

function error(code: ValidationErrorCode, path: string, message: string): ValidationError {
  return { code, path, message };
}

function fail<T>(code: ValidationErrorCode, path: string, message: string): Checked<T> {
  return { ok: false, errors: [error(code, path, message)] };
}
