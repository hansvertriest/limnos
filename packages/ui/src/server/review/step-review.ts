/**
 * @mechanic step-review
 * @responsibility Be the review's read model of a run's steps: which nodes and outputs the Steps group lists, each output's type, presence and hash, and how a node's output was made.
 * @hides A service over the engine's public API only (getRun, getNodes, readOutput for a stack's slice list, outputReaders), shown-file's guarded reads (every output, context file and instructions file it shows: a file over the shown limit is never read, and an output over it has a size and no hash, so it can't be viewed) and buddy-pipeline-context. Hides walking nodes in run order with stack sub-steps under their slice, which nodes are listed (agent nodes always, a step that didn't run greyed with no outputs present, for their `summary`; command nodes only when they declare outputs; stack nodes only as groups), an output's type from the snapshot's output spec, hashing an output's bytes (sha-256), the node states (didn't run, output missing, no outputs), the prompt and the agent settings from the snapshot's step definition and the pipeline's defaults (the prompt as written, unrendered: no transcript holds the one sent), the readers of each output and the PRs whose changes those readers made (from pr-review's node attribution), the context bundle, and caching per run and node state.
 * @interface list(run id) → step review list | undefined; node(run id, step-path) → step provenance | undefined; output(run id, step-path, name) → { text, type, hash } | { type, tooLarge } | undefined; hashOf(run id, step-path, name) → the current hash (none for an output too large to show); instructionsFile(run id, step-path) → its path in the snapshot.
 * @dependsOn engine-api, shown-file, buddy-pipeline-context, pr-review, output-readers, step-path-codec, ui-api-contract, step-review-list, step-provenance
 * @rejected Reading the node's output folder from disk: `runs/` is the engine's layout (r20), and readOutput already names every output.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { stepPathCodec } from '@limnos/engine';
import type { Engine, NodePath, OutputReaders, Pipeline, StepRun } from '@limnos/engine';
import type {
  ProvenanceContextFile,
  StepOutputEntry,
  StepOutputReader,
  StepOutputType,
  StepProvenance,
  StepReviewList,
  StepReviewNode,
  StepReviewSlice,
  StepReviewStack,
  TooLarge,
} from '../../contract/ui-api-contract.js';
import type { RunPipeline, RunPipelines } from '../buddy/run-pipeline.js';
import type { NodeTexts } from '../shown-file.js';

/** The parts of the engine step-review reads through (r31). */
export type StepReviewEngine = Pick<Engine, 'getRun' | 'getNodes' | 'readOutput' | 'outputReaders'>;

/** The guarded reads step-review shows file text through (shown-file): never a file over the shown limit. */
export type StepTexts = Pick<NodeTexts, 'output' | 'context' | 'files'>;

/** What an output's hash cache holds: its hash and size, its size when too large to show, or null when it doesn't exist. */
type OutputFacts = { readonly hash: string; readonly bytes: number } | { readonly tooLarge: TooLarge } | null;

/** One PR of a run as pr-review attributes it: its id and the storage paths of the nodes that made its commits. */
export interface PrSteps {
  readonly id: string;
  readonly steps: readonly string[];
}

/** Port to pr-review's node attribution: a run's PRs with their steps (empty when there are none). */
export interface PrStepsSource {
  prSteps(runId: string): Promise<readonly PrSteps[]>;
}

/** A step output as the review reads it: its text and hash, or its size when it is too large to show. */
export type ReviewedOutput = { readonly type: StepOutputType } & (
  | { readonly text: string; readonly hash: string; readonly tooLarge?: undefined }
  | { readonly tooLarge: TooLarge; readonly text?: undefined; readonly hash?: undefined }
);

/** The node statuses whose outputs can be reviewed (q10: as soon as the node finishes). */
const FINISHED: ReadonlySet<StepRun['status']> = new Set(['succeeded', 'failed', 'reused']);

const SUMMARY = 'summary';

/** sha-256 (hex) of a text's UTF-8 bytes. */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A step of a loaded pipeline (deep readonly): a top-level step or a stack's sub-step. */
type LoadedStep = Pipeline['steps'][number];
type LoadedSubStep = Extract<LoadedStep, { kind: 'stack' }>['steps'][number];
type LoadedDefinition = LoadedStep | LoadedSubStep;

/** A run node with its parsed path. */
interface Located {
  readonly node: StepRun;
  readonly path: NodePath;
}

export class StepReview {
  /** Output facts (hash and size) by run, node path, node state and output name, so an unchanged output is hashed once. */
  private readonly hashes = new Map<string, OutputFacts>();

  constructor(
    private readonly engine: StepReviewEngine,
    private readonly pipelines: RunPipelines,
    private readonly prs: PrStepsSource,
    private readonly texts: StepTexts,
  ) {}

  /** The run's Steps group; counts (viewed, comments, fixes) are left empty for step-output-review to fill in. */
  public async list(runId: string): Promise<StepReviewList | undefined> {
    const run = await this.pipelines.load(runId);
    if (run === undefined) {
      return undefined;
    }
    const located = locate(run.nodes);
    const entries: (StepReviewNode | StepReviewStack)[] = [];
    let present = 0;
    for (const { node, path } of located) {
      if (path.slice !== undefined) {
        continue;
      }
      if (node.kind === 'stack') {
        const stack = await this.stackEntry(run, node, path, located);
        if (stack !== undefined) {
          entries.push(stack);
          present += stack.slices.flatMap(slice => slice.nodes).reduce((sum, entry) => sum + presentOf(entry), 0);
        }
        continue;
      }
      const entry = await this.nodeEntry(run, node, path);
      if (entry !== undefined) {
        entries.push(entry);
        present += presentOf(entry);
      }
    }
    return { runId, entries, progress: { viewed: 0, present } };
  }

  /** How a node's outputs were made; the prompt is the definition's, as written (the transcript doesn't hold the one sent). */
  public async node(runId: string, storagePath: string): Promise<StepProvenance | undefined> {
    const run = await this.pipelines.load(runId);
    const target = run === undefined ? undefined : find(run.nodes, storagePath);
    if (run === undefined || target === undefined || target.node.kind === 'stack') {
      return undefined;
    }
    const { node, path } = target;
    const definition = definitionOf(run.pipeline, path);
    const readers = await this.engine.outputReaders(runId) ?? [];
    const prs = await this.prs.prSteps(runId);
    const located = locate(run.nodes);
    const outputs = outputSpecs(node, definition).map(({ name, type }) => ({
      name,
      type,
      readers: readersOf(target, name, readers, located, prs),
    }));
    const defaults = run.pipeline.defaults;
    const agent = definition?.kind === 'agent' ? definition : undefined;
    const instructions = agent?.instructions;
    const model = agent?.model ?? defaults.model;
    const tools = agent?.tools ?? defaults.tools;
    const permissionMode = agent === undefined ? undefined : agent.permissionMode ?? defaults.permissionMode;
    const maxTurns = agent?.maxTurns ?? defaults.maxTurns;
    return {
      runId,
      path: node.path,
      label: stepPathCodec.format(path, 'user'),
      kind: node.kind === 'agent' ? 'agent' : 'command',
      status: node.status,
      ...agent !== undefined ? { prompt: agent.prompt, promptAsWritten: true as const } : {},
      ...definition?.kind === 'command' ? { command: definition.run } : {},
      ...instructions !== undefined ? { instructions: { path: instructions, ...shownOf(await this.texts.files.read(join(run.snapshotDir, instructions))) } } : {},
      context: agent === undefined ? [] : await this.contextOf(run, target, agent, located),
      ...model !== undefined ? { model } : {},
      ...tools !== undefined ? { tools } : {},
      ...permissionMode !== undefined ? { permissionMode } : {},
      ...maxTurns !== undefined ? { maxTurns } : {},
      ...node.costUsd !== undefined ? { costUsd: node.costUsd } : {},
      ...node.turns !== undefined ? { turns: node.turns } : {},
      ...node.durationMs !== undefined ? { durationMs: node.durationMs } : {},
      ...node.reusedFrom !== undefined ? { reusedFrom: node.reusedFrom } : {},
      outputs,
      transcript: node.path,
    };
  }

  /** The node's instructions file on disk, as the run's snapshot holds it; undefined when it has none. */
  public async instructionsFile(runId: string, storagePath: string): Promise<string | undefined> {
    const run = await this.pipelines.load(runId);
    const target = run === undefined ? undefined : find(run.nodes, storagePath);
    const definition = run === undefined || target === undefined ? undefined : definitionOf(run.pipeline, target.path);
    return run === undefined || definition?.kind !== 'agent' || definition.instructions === undefined ? undefined : join(run.snapshotDir, definition.instructions);
  }

  /** One output's text, type and hash, or its size when too large to show; undefined when the node or the output isn't there. */
  public async output(runId: string, storagePath: string, name: string): Promise<ReviewedOutput | undefined> {
    const run = await this.pipelines.load(runId);
    const target = run === undefined ? undefined : find(run.nodes, storagePath);
    if (run === undefined || target === undefined || target.node.kind === 'stack') {
      return undefined;
    }
    const spec = outputSpecs(target.node, definitionOf(run.pipeline, target.path)).find(output => output.name === name);
    const shown = spec === undefined ? undefined : await this.texts.output(runId, target.path, name);
    if (spec === undefined || shown === undefined || shown.kind === 'missing') {
      return undefined;
    }
    const key = hashKey(runId, target.node, name);
    if (shown.kind === 'tooLarge') {
      this.hashes.set(key, { tooLarge: shown.tooLarge });
      return { type: spec.type, tooLarge: shown.tooLarge };
    }
    const hash = sha256(shown.text);
    this.hashes.set(key, { hash, bytes: shown.bytes });
    return { text: shown.text, type: spec.type, hash };
  }

  /** The output's current hash (what a viewed mark is stamped with, r33); undefined when it doesn't exist. */
  public async hashOf(runId: string, storagePath: string, name: string): Promise<string | undefined> {
    const run = await this.pipelines.load(runId);
    const target = run === undefined ? undefined : find(run.nodes, storagePath);
    if (target === undefined || target.node.kind === 'stack') {
      return undefined;
    }
    const facts = await this.facts(runId, target, name);
    return facts !== null && 'hash' in facts ? facts.hash : undefined;
  }

  /** An output's hash and size, or its size when too large to show (it has no hash then: it can't be viewed); null when it doesn't exist. */
  private async facts(runId: string, target: Located, name: string): Promise<OutputFacts> {
    const key = hashKey(runId, target.node, name);
    if (!this.hashes.has(key)) {
      const shown = await this.texts.output(runId, target.path, name);
      this.hashes.set(key, shown.kind === 'missing' ? null : shown.kind === 'tooLarge' ? { tooLarge: shown.tooLarge } : { hash: sha256(shown.text), bytes: shown.bytes });
    }
    return this.hashes.get(key) ?? null;
  }

  private async nodeEntry(run: RunPipeline, node: StepRun, path: NodePath): Promise<StepReviewNode | undefined> {
    if (node.kind === 'stack') {
      return undefined;
    }
    const specs = outputSpecs(node, definitionOf(run.pipeline, path));
    if (specs.length === 0) {
      return undefined;
    }
    const outputs: StepOutputEntry[] = [];
    if (!FINISHED.has(node.status)) {
      // A step that didn't run (yet) is listed greyed, so the order stays readable; it has nothing to read.
      return { type: 'node', path: node.path, label: stepPathCodec.format(path, 'user'), kind: node.kind, status: node.status, outputs: specs.map(({ name, type }) => ({ name, type, exists: false, viewed: false, comments: 0 })), fixes: 0 };
    }
    for (const { name, type } of specs) {
      const facts = await this.facts(run.runId, { node, path }, name);
      const present = facts === null ? {} : 'hash' in facts ? { hash: facts.hash, size: facts.bytes } : { size: facts.tooLarge.bytes, tooLarge: facts.tooLarge };
      outputs.push({ name, type, exists: facts !== null, ...present, viewed: false, comments: 0 });
    }
    return { type: 'node', path: node.path, label: stepPathCodec.format(path, 'user'), kind: node.kind, status: node.status, outputs, fixes: 0 };
  }

  private async stackEntry(run: RunPipeline, stack: StepRun, path: NodePath, located: readonly Located[]): Promise<StepReviewStack | undefined> {
    const titles = await this.sliceTitles(run, path.step);
    const slices = new Map<string, { label: string; title?: string; nodes: StepReviewNode[] }>();
    for (const sub of located) {
      const slice = sub.path.slice;
      if (sub.path.step !== path.step || slice === undefined) {
        continue;
      }
      const entry = await this.nodeEntry(run, sub.node, sub.path);
      if (entry === undefined) {
        continue;
      }
      const key = stepPathCodec.sliceKey(slice);
      const title = titles.get(slice.id);
      const group: { label: string; title?: string; nodes: StepReviewNode[] } = slices.get(key) ?? {
        label: stepPathCodec.format({ step: path.step, slice }, 'user'),
        ...title !== undefined ? { title } : {},
        nodes: [],
      };
      group.nodes.push(entry);
      slices.set(key, group);
    }
    if (slices.size === 0) {
      return undefined;
    }
    return {
      type: 'stack',
      path: stack.path,
      label: stepPathCodec.format(path, 'user'),
      status: stack.status,
      slices: [...slices].map(([key, group]): StepReviewSlice => ({ key, ...group })),
    };
  }

  /** Slice titles by id, from the slice list the stack iterated; empty when it can't be read. */
  private async sliceTitles(run: RunPipeline, stackId: string): Promise<Map<string, string>> {
    const stack = run.pipeline.steps.find(step => step.id === stackId);
    const titles = new Map<string, string>();
    if (stack?.kind !== 'stack') {
      return titles;
    }
    const text = await this.engine.readOutput(run.runId, { step: stack.foreach.slices.step }, stack.foreach.slices.output);
    try {
      const list = JSON.parse(text ?? '') as { slices?: { id?: unknown; title?: unknown }[] };
      for (const slice of list.slices ?? []) {
        if (typeof slice.id === 'string' && typeof slice.title === 'string') {
          titles.set(slice.id, slice.title);
        }
      }
    } catch {
      // No slice list to read: the slices go without titles.
    }
    return titles;
  }

  /** The node's context bundle: its context sources as the run resolved them, the engine-written files with their text. */
  private async contextOf(
    run: RunPipeline,
    target: Located,
    agent: Extract<LoadedDefinition, { kind: 'agent' }>,
    located: readonly Located[],
  ): Promise<ProvenanceContextFile[]> {
    const files: ProvenanceContextFile[] = [];
    const written = await this.texts.context(run.runId, target.path) ?? [];
    for (const source of agent.context) {
      switch (source.source) {
        case 'input': {
          const input = run.inputs.find(i => i.name === source.input);
          if (input?.path !== undefined) {
            files.push({ label: `input ${source.input}`, path: input.path });
          }
          break;
        }
        case 'file':
          files.push({ label: `file ${source.file}`, path: join(run.snapshotDir, source.file) });
          break;
        case 'repo':
          files.push({ label: `repo ${source.repo}`, path: source.paths.join(', ') });
          break;
        case 'step': {
          const from = located.find(l => l.path.step === source.step && l.path.slice === undefined);
          for (const [name, path] of Object.entries(from?.node.outputs ?? {})) {
            if (source.output === undefined || source.output === name) {
              files.push({ label: `step ${source.step}.${name}`, path });
            }
          }
          break;
        }
        case 'slice': {
          const slice = target.path.slice;
          if (source.slice === 'previous' && slice !== undefined && source.output !== undefined) {
            const before = located.find(l => l.path.step === target.path.step && l.path.subStep === target.path.subStep && l.path.slice?.index === slice.index - 1);
            const path = before?.node.outputs[source.output];
            if (path !== undefined) {
              files.push({ label: `previous slice ${source.output}`, path });
            }
          }
          break;
        }
        case 'slices':
          break;
      }
    }
    written.forEach((file, index) => {
      files.push({ label: file.label, path: file.path, index, ...shownOf(file.shown) });
    });
    return files;
  }
}

/** The run's nodes in run order with their parsed paths (a node whose path doesn't parse is left out). */
function locate(nodes: readonly StepRun[]): Located[] {
  return [...nodes]
    .sort((a, b) => a.order - b.order)
    .flatMap(node => {
      const parsed = stepPathCodec.parseStorage(node.path);
      return parsed.ok ? [{ node, path: parsed.value }] : [];
    });
}

function find(nodes: readonly StepRun[], storagePath: string): Located | undefined {
  return locate(nodes).find(l => l.node.path === storagePath);
}

/** A node's step as written: a top-level step, or a stack's sub-step. */
function definitionOf(pipeline: Pipeline, path: NodePath): LoadedDefinition | undefined {
  const step = pipeline.steps.find(s => s.id === path.step);
  if (step?.kind === 'stack') {
    return path.subStep === undefined ? undefined : step.steps.find(s => s.id === path.subStep);
  }
  return path.subStep === undefined ? step : undefined;
}

/** The outputs a node lists: its declared ones (untyped as `text`), then `summary` for an agent node. */
function outputSpecs(node: StepRun, definition: LoadedDefinition | undefined): { name: string; type: StepOutputType }[] {
  const declared: { name: string; type: StepOutputType }[] = definition !== undefined && definition.kind !== 'stack'
    ? definition.outputs.map(output => ({ name: output.name, type: output.type ?? 'text' }))
    : [];
  const listed = declared.filter(output => output.name !== SUMMARY);
  return node.kind === 'agent' ? [...listed, { name: SUMMARY, type: 'summary' }] : listed;
}

/**
 * The later nodes that read one output of `target`: each reader step (and sub-step) as the run ran
 * it, after `target`; inside the same stack only the same slice or the next one.
 */
function readersOf(target: Located, name: string, readers: readonly OutputReaders[], located: readonly Located[], prs: readonly PrSteps[]): StepOutputReader[] {
  const entry = readers.find(r => r.output.step === target.path.step && r.output.subStep === target.path.subStep && r.output.name === name);
  const found: StepOutputReader[] = [];
  for (const reader of entry?.readers ?? []) {
    for (const later of located) {
      if (later.node.order <= target.node.order || later.path.step !== reader.step || later.path.subStep !== reader.subStep) {
        continue;
      }
      const slice = target.path.slice;
      if (reader.step === target.path.step && slice !== undefined) {
        const index = later.path.slice?.index;
        if (index !== slice.index && index !== slice.index + 1) {
          continue;
        }
      }
      if (found.some(f => f.path === later.node.path && f.how === reader.how)) {
        continue;
      }
      found.push({
        path: later.node.path,
        label: stepPathCodec.format(later.path, 'user'),
        how: reader.how,
        prs: prs.filter(pr => pr.steps.includes(later.node.path)).map(pr => pr.id),
      });
    }
  }
  return found;
}

/** The outputs that can be viewed: they exist and are within the shown limit. */
function presentOf(entry: StepReviewNode): number {
  return entry.outputs.filter(output => output.exists && output.tooLarge === undefined).length;
}

/** The cache key of an output's hash: a node that runs again or finishes anew gets a new key. */
function hashKey(runId: string, node: StepRun, name: string): string {
  return [runId, node.path, node.status, node.finishedAt ?? '', node.fingerprint?.hash ?? '', name].join('\0');
}

/** A guarded read as the provenance carries it: the text, or the too-large state, or neither. */
function shownOf(shown: Awaited<ReturnType<StepTexts['output']>>): { text?: string; tooLarge?: TooLarge } {
  return shown.kind === 'text' ? { text: shown.text } : shown.kind === 'tooLarge' ? { tooLarge: shown.tooLarge } : {};
}
