// The public entry of @limnos/engine: the facade, the step-path codec and the entity types.
// Nothing else is reachable from outside the package (rule r1).
export { createEngine } from './api/engine.js';
export type { BranchesResult, Engine, LoadResult, PauseResult, PipelineFile, PreviewResult, RunHandle, StartResult } from './api/engine.js';
export type { PreviewAction, PreviewExtraContext, PreviewNode, PreviewNodeContext, PreviewReplay, PreviewWarning, RerunPreview } from './rerun/rerun-preview-result.js';
export type { EngineEvent, EventBody, EventEnvelope, EventType, LogStream } from './events/engine-event.js';
export type { EventFilter, EventListener } from './events/event-bus.js';
export type { ExtraContextFile, ExtraContextRequest, ExtraContextText, RerunRequest, RunRequest } from './run/run-request.js';
export type { PauseRequest } from './run/pause-request.js';
export type { InputValue, RerunMode, Run, RunDetails, RunOwner, RunStatus, RunSummary, StepWarning } from './run/run.js';
export type { RecoveredRun, RecoverOptions } from './runner/orphan-recovery.js';
export type { ExtraContextEntry, ExtraContextItem, ExtraContextTarget } from './run/extra-context.js';
export type { RepoBinding } from './run/repo-binding.js';
export type { RepoBranches } from './inputs/repo-branches.js';
export type { BranchRef, Refs, RepoRefs, RepoRestore, RestoredSlice } from './run/refs.js';
export type { Fingerprint, FingerprintComponent } from './fingerprint/fingerprint.js';
export type { StepRun, StepStatus, TokenUsage } from './run/step-run.js';
export type { ContextFile, NodeFiles, RunFilter, TranscriptEntry } from './store/run-store.js';
export type { EngineConfig, EngineOverrides, FileSystem, ProcessTable } from './config/engine-config.js';
export type { Pipeline } from './pipeline/pipeline.js';
export type { OutputReader, OutputReaders, PipelineStepRef, ReadKind } from './pipeline/output-readers.js';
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
