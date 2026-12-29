/**
 * @mechanic context-resolver
 * @responsibility Turn a step's context sources into a context bundle of paths, writing the files that don't exist yet into the node's context folder.
 * @hides A service with one strategy per source kind (Strategy). Hides where each source lives (inputs copy, earlier node outputs, the pipeline snapshot for `file:`, repo globs expanded inside the worktree, the current slice written as `context/slice.json`, the slicer's `slices.json` for `slices: all`, the same sub-step's output in every earlier slice for `slice: previous`), text inputs written as files, and the deterministic ordering and labels. An implicit source no YAML declares is appended after the declared ones: the run's extra context when the scope carries it (only nodes that run again), reduced to this node's selection by extra-context-targeting, each entry a path in the run's `extra-context/` folder, labelled by its relation: run-wide "Additional context from the user for rerun <id>"; own "Additional context from the user for this step (<target>), rerun <id>"; earlier in another slice "Fixed in the previous PR: <target> (<slice title>), rerun <id>"; earlier, not in another slice "Fixed in an earlier step: <target>, rerun <id>" (<target> in user form); and in a patch the node's previous outputs (the copies seeded into its output dir), labelled "Your previous output <name>".
 * @interface Context sources + execution-scope + node → context bundle (ordered label + path).
 * @dependsOn context-source, execution-scope, run-store, step-invocation, repo-binding, step-path, step-path-codec, pipeline, extra-context, extra-context-targeting
 * @rejected Inlining content into the prompt: rejected by the scope (context is always paths). Also rejected: each executor resolving its own context, which copies source knowledge into agent and command code.
 * @invariant Never inlines content; every entry is a path the agent can read.
 */
import { glob } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ExecutionScope } from '../execution/execution-scope.js';
import type { ContextEntry } from '../execution/step-invocation.js';
import type { DeepReadonly, Pipeline } from '../pipeline/pipeline.js';
import type { ContextSource } from '../schema/pipeline-schema.js';
import type { RunStore } from '../store/run-store.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import { extraContextTargeting } from './extra-context-targeting.js';
import type { SelectedEntry } from './extra-context-targeting.js';

/** The part of run-store the resolver uses. */
export type ContextStore = Pick<RunStore, 'writeContextFile' | 'snapshotFile'>;

/** Where a source is resolved: the scope and the node (storage path) whose context it is. */
export interface ResolveTarget {
  readonly scope: ExecutionScope;
  readonly node: string;
  /** The pipeline's steps, for the run order that decides which extra context the node gets. */
  readonly pipeline: Pick<Pipeline, 'steps'>;
  /** A patched node: its previous outputs (the copies in its output dir), by name. */
  readonly previousOutputs?: Readonly<Record<string, string>>;
}

/** Resolves one kind of context source (Strategy). */
export interface SourceStrategy<S extends ContextSource = ContextSource> {
  resolve(source: S, target: ResolveTarget): Promise<ContextEntry[]>;
}

type SourceOf<K extends ContextSource['source']> = Extract<ContextSource, { source: K }>;
type StrategyMap = { readonly [K in ContextSource['source']]: SourceStrategy<SourceOf<K>> };

export class ContextResolver {
  private readonly strategies: StrategyMap;

  constructor(store: ContextStore) {
    this.strategies = {
      input: new InputSource(store),
      step: new StepSource(),
      file: new FileSource(store),
      repo: new RepoSource(),
      slice: new SliceSource(store),
      slices: new SliceListSource(),
    };
  }

  /**
   * The bundle in source order; within a source, paths are sorted. The extra context in the scope
   * comes after them, in its own order (inherited entries first), and a patched node's previous
   * outputs last, by name.
   */
  public async resolve(sources: readonly DeepReadonly<ContextSource>[], target: ResolveTarget): Promise<ContextEntry[]> {
    const bundle: ContextEntry[] = [];
    for (const source of sources) {
      const strategy = this.strategies[source.source] as SourceStrategy;
      bundle.push(...await strategy.resolve(source as ContextSource, target));
    }
    bundle.push(...extraContextEntries(target));
    bundle.push(...Object.keys(target.previousOutputs ?? {}).sort().map((name): ContextEntry => ({ label: `Your previous output ${name}`, path: target.previousOutputs?.[name] ?? '', previous: true })));
    return bundle;
  }
}

/**
 * The node's selection of the user's extra context as labelled paths. A v2 run's texts share one
 * `note.md`, so a path is listed once.
 */
function extraContextEntries({ scope, node, pipeline }: ResolveTarget): ContextEntry[] {
  const entries = scope.extraContext ?? [];
  const address = extraContextTargeting.addressOf(node);
  if (entries.length === 0 || address === undefined) {
    return [];
  }
  const slices = scope.slice !== undefined ? { [address.step]: scope.slice.slices } : {};
  const order = extraContextTargeting.order(pipeline, slices);
  const seen = new Set<string>();
  const bundle: ContextEntry[] = [];
  for (const selected of extraContextTargeting.select(entries, address, order)) {
    const { entry } = selected;
    if (seen.has(entry.path)) {
      continue;
    }
    seen.add(entry.path);
    const label = extraContextLabel(selected);
    bundle.push({ label: entry.kind === 'text' ? label : `${label}: ${basename(entry.path)}`, path: entry.path, extra: true });
  }
  return bundle;
}

/** The label of one selected entry, by how it relates to the node (r2: only the resolver words it). */
function extraContextLabel({ entry, relation, target, acrossSlices, slice }: SelectedEntry): string {
  const rerun = `rerun ${entry.addedBy}`;
  const where = target !== undefined ? extraContextTargeting.format(target) : '';
  if (relation === 'run-wide') {
    return `Additional context from the user for ${rerun}`;
  }
  if (relation === 'own') {
    return `Additional context from the user for this step (${where}), ${rerun}`;
  }
  if (acrossSlices) {
    return `Fixed in the previous PR: ${where}${slice?.title !== undefined ? ` (${slice.title})` : ''}, ${rerun}`;
  }
  return `Fixed in an earlier step: ${where}, ${rerun}`;
}

class InputSource implements SourceStrategy<SourceOf<'input'>> {
  constructor(private readonly store: ContextStore) {}

  public async resolve(source: SourceOf<'input'>, { scope, node }: ResolveTarget): Promise<ContextEntry[]> {
    const value = scope.inputs[source.input];
    if (value === undefined) {
      return [];
    }
    const path = value.type === 'file'
      ? value.path
      : await this.store.writeContextFile(scope.runId, node, `input-${source.input}.txt`, value.value);
    return [{ label: `input ${source.input}`, path }];
  }
}

class StepSource implements SourceStrategy<SourceOf<'step'>> {
  public resolve(source: SourceOf<'step'>, { scope }: ResolveTarget): Promise<ContextEntry[]> {
    const outputs = scope.outputs[source.step];
    if (outputs === undefined) {
      return Promise.reject(new Error(`context: step \`${source.step}\` has not produced outputs`));
    }
    const names = source.output !== undefined ? [source.output] : Object.keys(outputs).sort();
    const entries: ContextEntry[] = [];
    for (const name of names) {
      const value = outputs[name];
      if (value === undefined) {
        return Promise.reject(new Error(`context: step \`${source.step}\` has no output \`${name}\``));
      }
      const paths = typeof value === 'string' ? [value] : value;
      paths.forEach((path, i) => entries.push({ label: `step ${source.step} output ${name}${paths.length > 1 ? ` (${i + 1} of ${paths.length})` : ''}`, path }));
    }
    return Promise.resolve(entries);
  }
}

class FileSource implements SourceStrategy<SourceOf<'file'>> {
  constructor(private readonly store: ContextStore) {}

  /** A `file:` source reads from the run's pipeline snapshot, so a rerun sees the same file. */
  public resolve(source: SourceOf<'file'>, { scope }: ResolveTarget): Promise<ContextEntry[]> {
    return Promise.resolve([{ label: `file ${source.file}`, path: this.store.snapshotFile(scope.runId, source.file) }]);
  }
}

class RepoSource implements SourceStrategy<SourceOf<'repo'>> {
  public async resolve(source: SourceOf<'repo'>, { scope }: ResolveTarget): Promise<ContextEntry[]> {
    const repo = scope.repos[source.repo];
    if (repo === undefined) {
      throw new Error(`context: no repo \`${source.repo}\``);
    }
    const files = new Set<string>();
    for await (const file of glob([...source.paths], { cwd: repo.worktree, exclude: path => path === '.git' || path.startsWith('.git/') })) {
      files.add(file);
    }
    return [...files].sort().map(file => ({ label: `repo ${source.repo}: ${file}`, path: join(repo.worktree, file) }));
  }
}

/** `slice: current` (the slice object as a file) and `slice: previous` (earlier slices' outputs). */
class SliceSource implements SourceStrategy<SourceOf<'slice'>> {
  constructor(private readonly store: ContextStore) {}

  public async resolve(source: SourceOf<'slice'>, { scope, node }: ResolveTarget): Promise<ContextEntry[]> {
    const current = scope.slice;
    if (current === undefined) {
      throw new Error('context: `slice:` sources only resolve inside a stack');
    }
    if (source.slice === 'current') {
      const { slice, position, branch } = current;
      const file = { ...slice, index: position.index, total: position.total, key: stepPathCodec.sliceKey(position), branch };
      const path = await this.store.writeContextFile(scope.runId, node, 'slice.json', `${JSON.stringify(file, null, 2)}\n`);
      return [{ label: `slice ${position.index} of ${position.total}: ${slice.title}`, path }];
    }
    const parsed = stepPathCodec.parseStorage(node);
    const subStep = parsed.ok ? parsed.value.subStep : undefined;
    const output = source.output ?? '';
    if (subStep === undefined) {
      throw new Error(`context: \`slice: previous\` needs a sub-step node, not \`${node}\``);
    }
    return current.previous.map((slice, i) => {
      const path = slice[subStep]?.[output];
      if (path === undefined) {
        throw new Error(`context: slice ${i + 1} has no output \`${output}\` of \`${subStep}\``);
      }
      return { label: `slice ${i + 1} ${subStep} output ${output}`, path };
    });
  }
}

/** `slices: all`: the slicer's `slices.json`. */
class SliceListSource implements SourceStrategy<SourceOf<'slices'>> {
  public resolve(_source: SourceOf<'slices'>, { scope }: ResolveTarget): Promise<ContextEntry[]> {
    if (scope.slice === undefined) {
      return Promise.reject(new Error('context: `slices: all` only resolves inside a stack'));
    }
    return Promise.resolve([{ label: 'all slices', path: scope.slice.slicesFile }]);
  }
}
