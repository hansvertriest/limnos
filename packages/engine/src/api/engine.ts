/**
 * @mechanic engine-api
 * @responsibility Be the engine's whole public surface: one facade object plus the exported types.
 * @hides A Facade and composition root (Factory: `createEngine(config)`). Hides every internal class and how they're wired; nothing else is exported from the package except step-path-codec and the entity types.
 * @interface createEngine(engine-config) → Engine { loadPipeline(path) → pipeline | validation-error[] }. The run, rerun and query methods arrive with their build steps.
 * @dependsOn pipeline-loader, pipeline-validator, template-engine, engine-config, pipeline, validation-error
 * @rejected Exporting the classes for clients to compose: every client then depends on internals and can't survive a refactor.
 * @invariant Returns plain data or handles, never formatted text.
 * @invariant In-process only in v1; a server can wrap it later without changing it.
 */
import { NodeFileSystem } from '../config/engine-config.js';
import type { EngineConfig } from '../config/engine-config.js';
import { PipelineLoader } from '../loader/pipeline-loader.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import { TemplateEngine } from '../template/template-engine.js';
import { PipelineValidator } from '../validator/pipeline-validator.js';
import { defaultRules } from '../validator/rules/default-rules.js';
import type { ValidationError } from '../validation/validation-error.js';

/** The result of loading a pipeline: a valid pipeline, or every error found. */
export type LoadResult =
  | { readonly ok: true; readonly pipeline: Pipeline }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

/** The engine's public surface. */
export interface Engine {
  /** Loads and validates a pipeline file (resolved against the project root). Never throws for a bad pipeline. */
  loadPipeline(path: string): Promise<LoadResult>;
}

class LimnosEngine implements Engine {
  constructor(private readonly loader: PipelineLoader) {}

  public async loadPipeline(path: string): Promise<LoadResult> {
    const result = await this.loader.load(path);
    return result.ok ? { ok: true, pipeline: result.value } : { ok: false, errors: result.errors };
  }
}

/** Builds an engine: the only place that wires concrete classes (rule r10). */
export function createEngine(config: EngineConfig): Engine {
  const fileSystem = config.overrides?.fileSystem ?? new NodeFileSystem();
  const validator = new PipelineValidator(defaultRules(fileSystem, new TemplateEngine()));
  return new LimnosEngine(new PipelineLoader(fileSystem, validator, config.projectRoot));
}
