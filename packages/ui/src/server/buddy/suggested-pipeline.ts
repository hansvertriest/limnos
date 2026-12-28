/**
 * @mechanic suggested-pipeline
 * @responsibility Turn a run's pipeline snapshot and its logged pipeline fixes into the suggested pipeline a Reforge runs with: check that each fix applies and keeps the pipeline valid, write the result as a folder laid out like a snapshot, and save one fix into the project's own file when the user asks.
 * @hides Applying unified diffs (unified-diff), the temporary copy a single fix is checked in, validating with the engine's own loader (loadPipelineFolder), the folder `.limnos/reviews/<run>/suggested-pipeline/` that is replaced as a whole on every build, the diff of every changed file against the snapshot, mapping a sub-step to its stack, and a target's project file (the run's pipeline file for `pipeline.yaml`, `<project>/<path>` for a file it references).
 * @interface new SuggestedPipelines(engine, projectRoot); check(run, change) → resolves, or throws FixRejected with the reason; build(run, fixes) → SuggestedPipeline; saveToProject(run, change) → the project file written, relative to the project root (throws FixRejected).
 * @dependsOn engine-api, ui-api-contract, buddy-pipeline-context, review-fix-list
 * @rejected The buddy writing the pipeline: it never writes; the user logs a fix and the server applies it.
 * @rejected Rerunning with `--pipeline <project file>` after saving the fixes there: the run's snapshot is what the review saw, and the project's files may have moved on.
 * @invariant The run's snapshot is never changed.
 */
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { Engine, Pipeline, ValidationError } from '@limnos/engine';
import type { PipelineChange, ReviewFix, SuggestedPipeline } from '../../contract/ui-api-contract.js';
import { REVIEWS_DIR } from './buddy-log-store.js';
import { FixRejected } from './fix-list.js';
import type { RunPipeline } from './run-pipeline.js';
import { DiffRejected, applyUnifiedDiff, createUnifiedDiff, createsFile } from './unified-diff.js';

/** The engine call the suggested pipeline is validated with. */
export type SuggestedPipelineEngine = Pick<Engine, 'loadPipelineFolder'>;

export const SNAPSHOT_PIPELINE = 'pipeline.yaml';

/** The folder of a run's suggested pipeline, relative to the project root. */
export function suggestedPipelineDir(runId: string): string {
  return `${REVIEWS_DIR}/${encodeURIComponent(runId)}/suggested-pipeline`;
}

export class SuggestedPipelines {
  constructor(
    private readonly engine: SuggestedPipelineEngine,
    private readonly projectRoot: string,
  ) {}

  /** Checks one change alone against the snapshot: its target, that the diff applies, that the pipeline stays valid and has the step. */
  public async check(run: RunPipeline, change: PipelineChange): Promise<void> {
    checkTarget(run, change);
    const dir = await mkdtemp(join(tmpdir(), 'limnos-pipeline-fix-'));
    try {
      await cp(run.snapshotDir, dir, { recursive: true });
      await this.applyTo(dir, change, rejected);
      const pipeline = await this.validate(dir);
      if (!hasStep(pipeline, change.step)) {
        throw new FixRejected(`the pipeline has no step \`${change.step}\` (its steps: ${stepIds(pipeline).join(', ')})`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Writes the snapshot with every pipeline fix applied, in list order, to the run's
   * suggested-pipeline folder, and validates it. A fix that no longer applies, or a result the
   * engine refuses, is the answer's `error`.
   */
  public async build(run: RunPipeline, fixes: readonly ReviewFix[]): Promise<SuggestedPipeline> {
    const changes = fixes.filter((fix): fix is ReviewFix & { pipeline: PipelineChange } => fix.pipeline !== undefined);
    const relativeDir = suggestedPipelineDir(run.runId);
    const dir = join(this.projectRoot, relativeDir);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dirname(dir), { recursive: true });
    await cp(run.snapshotDir, dir, { recursive: true });
    const base = { dir: relativeDir, fixes: changes.length };
    try {
      for (const fix of changes) {
        checkTarget(run, fix.pipeline);
        await this.applyTo(dir, fix.pipeline, reason => new FixRejected(`fix ${fix.id} of ${fix.pr} (${fix.problem}) no longer applies: ${reason}`));
      }
      const pipeline = await this.validate(dir);
      const targets = [...new Set(changes.map(fix => fix.pipeline.target))];
      const diffs = await Promise.all(targets.map(async target => createUnifiedDiff(await readText(join(run.snapshotDir, target)), await readFile(join(dir, target), 'utf8'), target)));
      return { ...base, steps: topSteps(pipeline, changes.map(fix => fix.pipeline.step)), diff: diffs.join('') };
    } catch (error) {
      if (error instanceof FixRejected) {
        return { ...base, steps: topSteps(run.pipeline, changes.map(fix => fix.pipeline.step)), diff: '', error: error.message };
      }
      throw error;
    }
  }

  /** Applies one change to the project's own file (its pipeline file, or a context file); refused when the diff doesn't apply to it as it is now. */
  public async saveToProject(run: RunPipeline, change: PipelineChange): Promise<string> {
    checkTarget(run, change);
    const file = change.target === SNAPSHOT_PIPELINE ? run.sourcePipelineFile : join(this.projectRoot, change.target);
    const inside = relative(this.projectRoot, file);
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
      throw new FixRejected(`${file} is not inside the project`);
    }
    await this.applyTo(file, change, reason => new FixRejected(`it does not apply to ${inside} as it is now: ${reason}`), true);
    return inside;
  }

  /** Applies a change in a folder laid out like a snapshot, or to one file (`asFile`). */
  private async applyTo(path: string, change: PipelineChange, refuse: (reason: string) => FixRejected, asFile = false): Promise<void> {
    const file = asFile ? path : join(path, change.target);
    const before = await readText(file);
    if (before === undefined && !createsFile(change.diff)) {
      throw refuse(`there is no ${change.target}`);
    }
    try {
      const after = applyUnifiedDiff(before ?? '', change.diff, change.target);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, after);
    } catch (error) {
      if (error instanceof DiffRejected) {
        throw refuse(error.message);
      }
      throw error;
    }
  }

  private async validate(dir: string): Promise<Pipeline> {
    const loaded = await this.engine.loadPipelineFolder(dir);
    if (!loaded.ok) {
      throw new FixRejected(`the pipeline would not be valid: ${loaded.errors.map(describe).join('; ')}`);
    }
    return loaded.pipeline;
  }
}

function rejected(reason: string): FixRejected {
  return new FixRejected(`the diff does not apply to the run's pipeline: ${reason}`);
}

/** A change's target is the pipeline, a file it references, or a new file the diff makes. */
function checkTarget(run: RunPipeline, change: PipelineChange): void {
  const known = change.target === SNAPSHOT_PIPELINE || run.referencedFiles.some(file => file.path === change.target);
  if (!known && !createsFile(change.diff)) {
    throw new FixRejected(`${change.target} is not part of the run's pipeline: the target is \`pipeline.yaml\` or a file it references (${run.referencedFiles.map(f => f.path).join(', ') || 'none'}), or a new file (\`--- /dev/null\`)`);
  }
}

function describe(error: ValidationError): string {
  const at = error.file !== undefined ? `${error.file.split('/').at(-1) ?? error.file}${error.line !== undefined ? `:${error.line}` : ''} ` : '';
  return `${at}${error.path !== '' ? `${error.path}: ` : ''}${error.message}`;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

function stepIds(pipeline: Pipeline): string[] {
  return pipeline.steps.flatMap(step => step.kind === 'stack' ? [step.id, ...step.steps.map(sub => sub.id)] : [step.id]);
}

function hasStep(pipeline: Pipeline, id: string): boolean {
  return stepIds(pipeline).includes(id);
}

/** The top-level steps of these ids (a sub-step's stack), in pipeline order. */
function topSteps(pipeline: Pipeline, ids: readonly string[]): string[] {
  return pipeline.steps
    .filter(step => ids.includes(step.id) || (step.kind === 'stack' && step.steps.some(sub => ids.includes(sub.id))))
    .map(step => step.id);
}
