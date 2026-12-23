/**
 * @mechanic context-resolver
 * @responsibility Turn a step's context sources into a context bundle of paths, writing the files that don't exist yet into the node's context folder.
 * @hides A service with one strategy per source kind (Strategy). Hides where each source lives (inputs copy, earlier node outputs, the pipeline snapshot for `file:`, repo globs expanded inside the worktree; slice sources arrive with the stack), text inputs written as files, and the deterministic ordering and labels.
 * @interface Context sources + execution-scope + node → context bundle (ordered label + path).
 * @dependsOn context-source, execution-scope, run-store, step-invocation
 * @rejected Inlining content into the prompt: rejected by the scope (context is always paths). Also rejected: each executor resolving its own context, which copies source knowledge into agent and command code.
 * @invariant Never inlines content; every entry is a path the agent can read.
 */
import { glob } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExecutionScope } from '../execution/execution-scope.js';
import type { ContextEntry } from '../execution/step-invocation.js';
import type { DeepReadonly } from '../pipeline/pipeline.js';
import type { ContextSource } from '../schema/pipeline-schema.js';
import type { RunStore } from '../store/run-store.js';

/** The part of run-store the resolver uses. */
export type ContextStore = Pick<RunStore, 'writeContextFile' | 'snapshotFile'>;

/** Where a source is resolved: the scope and the node (storage path) whose context it is. */
export interface ResolveTarget {
  readonly scope: ExecutionScope;
  readonly node: string;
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
      slice: new NotYetSupported('`slice:` context needs stacks (build step 3)'),
      slices: new NotYetSupported('`slices: all` context needs stacks (build step 3)'),
    };
  }

  /** The bundle in source order; within a source, paths are sorted. */
  public async resolve(sources: readonly DeepReadonly<ContextSource>[], target: ResolveTarget): Promise<ContextEntry[]> {
    const bundle: ContextEntry[] = [];
    for (const source of sources) {
      const strategy = this.strategies[source.source] as SourceStrategy;
      bundle.push(...await strategy.resolve(source as ContextSource, target));
    }
    return bundle;
  }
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

class NotYetSupported implements SourceStrategy {
  constructor(private readonly reason: string) {}

  public resolve(): Promise<ContextEntry[]> {
    return Promise.reject(new Error(this.reason));
  }
}
