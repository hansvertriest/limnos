import type { PipelineDraft } from '../schema/pipeline-schema.js';

/**
 * @entity pipeline
 * @holds A validated pipeline: name (kebab-case), description, the declared inputs, `defaults` for agent steps (model, tools, permissionMode, maxTurns), pipeline-level `env`, the ordered steps, its source file and the list of every file it references (instructions and `file:` context). Exported type.
 * @invariant Only pipeline-loader produces one, and only after schema and reference checks pass: holding a pipeline means it is valid.
 * @invariant Step ids are unique across the whole pipeline, sub-steps of a stack included.
 * @invariant It declares at least one repo (an input of type git).
 * @invariant Immutable once loaded.
 * @dependsOn input-spec, step-definition, pipeline-schema
 */
export type Pipeline = DeepReadonly<PipelineDraft & {
  /** Absolute path of the pipeline file. */
  sourceFile: string;
  /** Every instructions and `file:` context path, as written (relative to the project root), without duplicates. */
  referencedFiles: string[];
}>;

/** @entity pipeline */
export type DeepReadonly<T> = T extends (infer E)[]
  ? readonly DeepReadonly<E>[]
  : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
