/**
 * @entity execution-scope
 * @holds Internal. What a node can see at run time: run id, workspace path, repo bindings, input values, the output paths of every finished node, and inside a stack the current slice, its position, the stack's slice list, branch and the earlier slices' nodes; plus the node's output dir; and the run's whole extra context (every entry with its target), present only for nodes that run again. Which entries a node gets is not decided here but by extra-context-targeting. And the node's repos: every repo for a top-level node, inside a stack the repos its slice lists (all when it lists none).
 * @invariant Built only by the runners (pipeline-runner, stack-runner); grows as nodes finish and is never rewritten.
 * @invariant The node's repos are resolved once, by the runners (r9): stack-runner for a slice, all repos at top level; everyone else reads them here.
 * @invariant The single source both template-engine and context-resolver read from, so templates and context always agree.
 * @dependsOn repo-binding, slice, step-path, run, extra-context
 */
import type { ExtraContextEntry } from '../run/extra-context.js';
import type { InputValue } from '../run/run.js';
import type { RepoBinding } from '../run/repo-binding.js';
import type { Slice } from '../schema/pipeline-schema.js';
import type { SlicePosition } from '../step-path/step-path.js';

export interface ExecutionScope {
  readonly runId: string;
  readonly workspace: string;
  readonly repos: Readonly<Record<string, RepoBinding>>;
  /** The repos this node works on, by name: all of them at top level, inside a stack the slice's repos (all when it lists none). */
  readonly nodeRepos: readonly string[];
  readonly inputs: Readonly<Record<string, InputValue>>;
  /** Output paths of every finished node, by step id then output name; a stack's are lists across slices. */
  readonly outputs: Readonly<Record<string, Readonly<Record<string, string | readonly string[]>>>>;
  /** Inside a stack: the current slice. */
  readonly slice?: SliceScope;
  /** The current node's output dir. */
  readonly outputDir: string;
  /**
   * The run's whole extra context, every entry with its target; only in the scope of nodes that
   * run again (never a reused node's). Which entries a node gets is extra-context-targeting's call.
   */
  readonly extraContext?: readonly ExtraContextEntry[];
}

/** @entity execution-scope */
export interface SliceScope {
  readonly slice: Slice;
  readonly position: SlicePosition;
  /** The stack's whole slice list, in order. */
  readonly slices: readonly Slice[];
  readonly branch: string;
  /** Path of the slicer's `slices.json`. */
  readonly slicesFile: string;
  /** Outputs of every earlier slice, in order: per slice, output paths by sub-step id then name. */
  readonly previous: readonly Readonly<Record<string, Readonly<Record<string, string>>>>[];
}

/** Output paths of a finished node by name; a stack's are lists across its slices. */
export type NodeOutputs = Readonly<Record<string, string | readonly string[]>>;

/** A scope that also sees a finished node's outputs. Returns a new scope; the old one is never changed. */
export function withOutputs(scope: ExecutionScope, stepId: string, outputs: NodeOutputs): ExecutionScope {
  return { ...scope, outputs: { ...scope.outputs, [stepId]: outputs } };
}

/** The scope without the extra context, as a reused node sees it. */
export function withoutExtraContext(scope: ExecutionScope): ExecutionScope {
  const { extraContext: _omitted, ...rest } = scope;
  return rest;
}

/** The scope as one node sees it, with its own output dir. */
export function forNode(scope: ExecutionScope, outputDir: string): ExecutionScope {
  return { ...scope, outputDir };
}
