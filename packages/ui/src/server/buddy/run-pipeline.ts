/**
 * @mechanic buddy-pipeline-context
 * @responsibility Give the Review Buddy the pipeline its run ran: the snapshot's YAML and steps, the files they reference as the run used them, the run's inputs, every node's status and outputs, the folders it may read, and a node's transcript on demand.
 * @hides Reading all of it through the engine's public API only (getRun, getRunPipeline, readTranscript), finding the snapshot folder from the loaded pipeline's source file, the read roots (the snapshot folder, the input copies, each node's output folder; never the rest of the run folder), parsing a step address in user or storage form, and trimming a transcript to its last entries.
 * @interface RunPipelines.load(runId) → run pipeline | undefined; transcript(runId, step) → trimmed text.
 * @dependsOn engine-api
 * @rejected Reading `runs/<id>/` paths directly: the layout is the engine's; the public API names every file the buddy needs.
 * @invariant The read roots never include the run's workspace, its events or another run's folder.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stepPathCodec } from '@limnos/engine';
import type { Engine, Pipeline, StepRun, TranscriptEntry } from '@limnos/engine';

/** The parts of the engine the buddy reads its run's pipeline through. */
export type RunPipelineEngine = Pick<Engine, 'getRun' | 'getRunPipeline' | 'readTranscript'>;

/** One input of the run as the buddy sees it: a text's value, a file's copy in the run. */
export interface RunInputFact {
  readonly name: string;
  readonly type: 'file' | 'text';
  /** A text input's value. */
  readonly value?: string;
  /** A file input's copy in the run (absolute). */
  readonly path?: string;
  /** Where a file input came from, as the user gave it. */
  readonly source?: string;
}

/** A file the pipeline references (instructions, `file:` context), as written and as the run used it. */
export interface ReferencedFile {
  /** As written in the pipeline: relative to the project root, e.g. `context/implement.md`. */
  readonly path: string;
  /** Its copy in the run's snapshot (absolute). */
  readonly file: string;
}

/** The pipeline a run ran, and what the buddy may know of it. */
export interface RunPipeline {
  readonly runId: string;
  /** The snapshot folder (`pipeline.yaml` and the referenced files), absolute. */
  readonly snapshotDir: string;
  /** The snapshot's `pipeline.yaml`, absolute. */
  readonly pipelineFile: string;
  /** Its text, as the run used it. */
  readonly yaml: string;
  readonly pipeline: Pipeline;
  /** The project's pipeline file the run was started from (absolute): where its `pipeline.yaml` came from. */
  readonly sourcePipelineFile: string;
  readonly referencedFiles: readonly ReferencedFile[];
  readonly inputs: readonly RunInputFact[];
  /** Every node of the run, in run order. */
  readonly nodes: readonly StepRun[];
  readonly status: string;
}

/** The longest trimmed transcript, in characters, and the most one entry keeps. */
const MAX_TRANSCRIPT = 12_000;
const MAX_ENTRY = 800;

export class RunPipelines {
  constructor(private readonly engine: RunPipelineEngine) {}

  /** The run's pipeline; undefined for an unknown run or a snapshot that no longer loads. */
  public async load(runId: string): Promise<RunPipeline | undefined> {
    const details = await this.engine.getRun(runId);
    const loaded = await this.engine.getRunPipeline(runId);
    if (details === undefined || loaded === undefined || !loaded.ok) {
      return undefined;
    }
    const pipeline = loaded.pipeline;
    const snapshotDir = dirname(pipeline.sourceFile);
    const inputs = Object.entries(details.run.inputs).map(([name, input]): RunInputFact => input.type === 'text'
      ? { name, type: 'text', value: input.value }
      : { name, type: 'file', path: input.path, source: input.source });
    return {
      runId,
      snapshotDir,
      pipelineFile: pipeline.sourceFile,
      yaml: await readFile(pipeline.sourceFile, 'utf8'),
      pipeline,
      sourcePipelineFile: details.run.pipelineFile,
      referencedFiles: pipeline.referencedFiles.map(path => ({ path, file: join(snapshotDir, path) })),
      inputs,
      nodes: [...details.steps].sort((a, b) => a.order - b.order),
      status: details.run.status,
    };
  }

  /** What the buddy may read besides the PR checkout: the snapshot folder, the input copies and the nodes' output folders. */
  public readRoots(run: RunPipeline): string[] {
    const roots = new Set<string>([run.snapshotDir]);
    for (const input of run.inputs) {
      if (input.path !== undefined) {
        roots.add(input.path);
      }
    }
    for (const node of run.nodes) {
      for (const path of Object.values(node.outputs)) {
        roots.add(dirname(path));
      }
    }
    return [...roots];
  }

  /** A node's transcript, trimmed to its last entries; `step` in user form (`build:02/implement`) or storage form. */
  public async transcript(runId: string, step: string): Promise<string> {
    const parsed = stepPathCodec.parse(step.includes('/') && !step.includes(':') ? storageToUser(step) : step);
    if (!parsed.ok) {
      return `${step} is not a step: ${parsed.errors.map(e => e.message).join('; ')}`;
    }
    const entries = await this.engine.readTranscript(runId, parsed.value);
    if (entries === undefined) {
      return `run ${runId} has no node ${step}.`;
    }
    if (entries.length === 0) {
      return `${step} has no transcript.`;
    }
    return trimTranscript(entries);
  }
}

/** `build/02-auth-api/implement` → `build:02/implement`, so the codec's user form parses it. */
function storageToUser(path: string): string {
  const [step, slice, subStep] = path.split('/');
  const index = /^(\d+)-/.exec(slice ?? '')?.[1];
  return `${step ?? ''}${index !== undefined ? `:${index}` : slice !== undefined ? `:${slice}` : ''}${subStep !== undefined ? `/${subStep}` : ''}`;
}

/** The last entries that fit, each cut to {@link MAX_ENTRY} characters, oldest first. */
export function trimTranscript(entries: readonly TranscriptEntry[]): string {
  const lines: string[] = [];
  let size = 0;
  let dropped = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry === undefined) {
      continue;
    }
    const who = entry.type === 'log' ? entry.stream : entry.role;
    const text = entry.text.length > MAX_ENTRY ? `${entry.text.slice(0, MAX_ENTRY)} …(cut)` : entry.text;
    const line = `[${who}] ${text}`;
    if (size + line.length > MAX_TRANSCRIPT && lines.length > 0) {
      dropped = i + 1;
      break;
    }
    lines.unshift(line);
    size += line.length;
  }
  return [...dropped > 0 ? [`(the first ${dropped} of ${entries.length} entries are left out)`] : [], ...lines].join('\n');
}
