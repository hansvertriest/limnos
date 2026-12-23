// The public entry of @limnos/engine: the facade, the step-path codec and the entity types.
// Nothing else is reachable from outside the package (rule r1).
export { createEngine } from './api/engine.js';
export type { Engine, LoadResult } from './api/engine.js';
export type { EngineConfig, EngineOverrides, FileSystem } from './config/engine-config.js';
export type { Pipeline } from './pipeline/pipeline.js';
export type {
  AgentStep,
  CommandStep,
  ContextSource,
  InputSpec,
  OutputSpec,
  Slice,
  SliceList,
  StackStep,
  StepDefinition,
  SubStepDefinition,
} from './schema/pipeline-schema.js';
export { stepPathCodec } from './step-path/step-path-codec.js';
export type { StepPathCodec } from './step-path/step-path-codec.js';
export type { NodePath, SlicePosition, SliceSelector, StepPath } from './step-path/step-path.js';
export type { Checked, ValidationError, ValidationErrorCode } from './validation/validation-error.js';
