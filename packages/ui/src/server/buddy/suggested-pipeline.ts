/**
 * @mechanic suggested-pipeline
 * @responsibility Turn a run's pipeline snapshot and its logged pipeline fixes into the suggested pipeline a Reforge runs with: check that each fix applies and keeps the pipeline valid, write the result as a folder laid out like a snapshot, and save one fix into the project's own file when the user asks.
 * @hides Applying unified diffs (unified-diff), the temporary copy a single fix is checked in, validating with the engine's own loader (loadPipelineFolder), the folder `.limnos/reviews/<run>/suggested-pipeline/`, built in a staging folder beside it and renamed into place only when the run's pipeline fixes changed (keyed by their hash), one build per run at a time, where a change may write (never outside the project, never in a dot-folder, a new file only under a folder the pipeline already uses, never over a file that exists), the diff of every changed file against the snapshot, mapping a sub-step to its stack, and a target's project file (the run's pipeline file for `pipeline.yaml`, `<project>/<path>` for a file it references).
 * @interface new SuggestedPipelines(engine, projectRoot); check(run, change) → resolves, or throws FixRejected with the reason; build(run, fixes) → SuggestedPipeline; saveToProject(run, change) → the project file written, relative to the project root (throws FixRejected).
 * @dependsOn engine-api, ui-api-contract, buddy-pipeline-context, review-fix-list
 * @rejected The buddy writing the pipeline: it never writes; the user logs a fix and the server applies it.
 * @rejected Rerunning with `--pipeline <project file>` after saving the fixes there: the run's snapshot is what the review saw, and the project's files may have moved on.
 * @invariant The run's snapshot is never changed.
 */
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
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

type PipelineFix = ReviewFix & { pipeline: PipelineChange };

export class SuggestedPipelines {
  /** Per run: the build in progress, so builds of one run never overlap. */
  private readonly building = new Map<string, Promise<SuggestedPipeline>>();
  /** Per run: the last build in the folder, by the hash of the fixes it was built from. */
  private readonly built = new Map<string, { readonly key: string; readonly result: SuggestedPipeline }>();

  constructor(
    private readonly engine: SuggestedPipelineEngine,
    private readonly projectRoot: string,
  ) {}

  /** Checks one change alone against the snapshot: its target, that the diff applies, that the pipeline stays valid and has the step. */
  public async check(run: RunPipeline, change: PipelineChange): Promise<void> {
    checkTarget(run, change, this.projectRoot);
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
   * The snapshot with every pipeline fix applied, in list order, in the run's suggested-pipeline
   * folder, validated. A fix that no longer applies, or a result the engine refuses, is the answer's
   * `error`, and then there is no folder. The folder is rebuilt only when the fixes changed, in a
   * staging folder that is renamed into place, so a reader never sees it half-written.
   */
  public build(run: RunPipeline, fixes: readonly ReviewFix[]): Promise<SuggestedPipeline> {
    const previous = this.building.get(run.runId) ?? Promise.resolve(undefined);
    const next = previous.catch(() => undefined).then(() => this.buildNow(run, fixes));
    this.building.set(run.runId, next);
    const settled = (): void => {
      if (this.building.get(run.runId) === next) {
        this.building.delete(run.runId);
      }
    };
    next.then(settled, settled);
    return next;
  }

  private async buildNow(run: RunPipeline, fixes: readonly ReviewFix[]): Promise<SuggestedPipeline> {
    const changes = fixes.filter((fix): fix is PipelineFix => fix.pipeline !== undefined);
    const key = fixesKey(changes);
    const relativeDir = suggestedPipelineDir(run.runId);
    const dir = join(this.projectRoot, relativeDir);
    const last = this.built.get(run.runId);
    if (last !== undefined && last.key === key && (last.result.error !== undefined || await exists(join(dir, SNAPSHOT_PIPELINE)))) {
      return last.result;
    }
    await mkdir(dirname(dir), { recursive: true });
    const staging = await mkdtemp(`${dir}.building-`);
    try {
      await cp(run.snapshotDir, staging, { recursive: true });
      const result = await this.assemble(run, changes, staging, relativeDir);
      if (result.error === undefined) {
        await swapIn(staging, dir);
      } else {
        await rm(dir, { recursive: true, force: true });
      }
      this.built.set(run.runId, { key, result });
      return result;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** Applies the fixes in `dir` (a copy of the snapshot) and validates it. */
  private async assemble(run: RunPipeline, changes: readonly PipelineFix[], dir: string, relativeDir: string): Promise<SuggestedPipeline> {
    const base = { dir: relativeDir, fixes: changes.length };
    try {
      for (const fix of changes) {
        checkTarget(run, fix.pipeline, this.projectRoot);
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
    checkTarget(run, change, this.projectRoot);
    const file = change.target === SNAPSHOT_PIPELINE ? run.sourcePipelineFile : join(this.projectRoot, change.target);
    const inside = relative(this.projectRoot, file);
    if (!isInside(inside) || !isInside(relative(await realpath(this.projectRoot), await realExisting(file)))) {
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
    if (before !== undefined && createsFile(change.diff)) {
      throw refuse(`the diff makes ${change.target} as a new file (\`--- /dev/null\`), but it already exists`);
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

/**
 * Where a change may write: the pipeline (`pipeline.yaml`), a file it references, or a new file
 * (`--- /dev/null`) under a folder the pipeline already uses (the pipeline file's folder or a
 * referenced file's). Never outside the project and never in a dot-folder such as `.git/`.
 */
function checkTarget(run: RunPipeline, change: PipelineChange, projectRoot: string): void {
  const target = change.target;
  if (target === SNAPSHOT_PIPELINE) {
    return;
  }
  const parts = target.split('/');
  if (isAbsolute(target) || parts.some(part => part === '' || part === '..')) {
    throw new FixRejected(`${target} is not a path inside the project`);
  }
  if (parts.some(part => part.startsWith('.'))) {
    throw new FixRejected(`${target} is in a dot-folder (or is a dot-file): a pipeline fix never writes there`);
  }
  if (run.referencedFiles.some(file => file.path === target)) {
    return;
  }
  const folders = usedFolders(run, projectRoot);
  if (!createsFile(change.diff) || !folders.some(folder => folder === '' || target.startsWith(`${folder}/`))) {
    throw new FixRejected(`${target} is not part of the run's pipeline: the target is \`pipeline.yaml\` or a file it references (${run.referencedFiles.map(f => f.path).join(', ') || 'none'}), or a new file (\`--- /dev/null\`) in a folder the pipeline uses (${folders.map(folder => folder === '' ? 'the project root' : `${folder}/`).join(', ')})`);
  }
}

/** The project folders the pipeline uses, relative to the project root ('' for the root): its file's and its referenced files'. */
function usedFolders(run: RunPipeline, projectRoot: string): string[] {
  const folders = new Set<string>();
  const own = relative(projectRoot, dirname(run.sourcePipelineFile)).split(sep).join('/');
  if (own === '' || isInside(own)) {
    folders.add(own);
  }
  for (const file of run.referencedFiles) {
    const folder = posix.dirname(file.path);
    folders.add(folder === '.' ? '' : folder);
  }
  return [...folders];
}

/** Whether a path relative to a folder names something strictly inside it. */
function isInside(path: string): boolean {
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !path.startsWith('../') && !isAbsolute(path);
}

/** The real path of a file, or of its nearest folder that exists, so a symlink can't lead out of the project. */
async function realExisting(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch {
    const parent = dirname(file);
    return parent === file ? file : join(await realExisting(parent), file.slice(parent.length));
  }
}

/** Renames the staging folder over the folder: the old one is moved aside first, then removed. */
async function swapIn(staging: string, dir: string): Promise<void> {
  const aside = `${staging}.old`;
  try {
    await rename(dir, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  await rename(staging, dir);
  await rm(aside, { recursive: true, force: true });
}

/** What a build depends on of the fixes: their ids, what they say and their changes, in order. */
function fixesKey(changes: readonly PipelineFix[]): string {
  return createHash('sha256').update(JSON.stringify(changes.map(fix => [fix.id, fix.pr, fix.problem, fix.pipeline]))).digest('hex');
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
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
