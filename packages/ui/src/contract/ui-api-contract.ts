/**
 * @entity ui-api-contract
 * @holds The wire contract shared by server and browser: the routes, and only the shapes that differ from engine types: run view (run + nodes in run order, each with its user-form label + refs + `owned`), pipeline entry (path, name, inputs, valid, validation errors), api error, node log, node context entry, the rerun body, and stream frames (snapshot, event with its sequence number, run-list change, end). Every other shape is the engine's exported type, imported with `import type` and re-exported.
 * @invariant The only module browser code imports for types; it holds type-only imports from the engine and no runtime code from it.
 * @invariant A shape is added here only when the wire differs from the engine type.
 * @dependsOn run, step-run, refs, engine-event, validation-error, rerun-preview-result, run-request, extra-context, pipeline
 */
import type {
  ContextFile,
  EngineEvent,
  InputSpec,
  LogStream,
  Pipeline,
  Refs,
  RerunMode,
  Run,
  RunStatus,
  RunSummary,
  StepRun,
  ValidationError,
} from '@limnos/engine';

export type {
  EngineEvent,
  ExtraContextItem,
  InputSpec,
  LogStream,
  Pipeline,
  Refs,
  RerunMode,
  RerunPreview,
  Run,
  RunStatus,
  RunSummary,
  Slice,
  StepRun,
  TranscriptEntry,
  ValidationError,
} from '@limnos/engine';

/** Every API route lives under this prefix; anything else is the static bundle. */
export const API_PREFIX = '/api';

/**
 * The routes, as URL builders. A node is named by its storage step-path (`build/02-auth-api/implement`),
 * URL-encoded as one segment.
 */
export const routes = {
  pipelines: () => `${API_PREFIX}/pipelines`,
  validate: () => `${API_PREFIX}/validate`,
  runs: () => `${API_PREFIX}/runs`,
  runListEvents: () => `${API_PREFIX}/events`,
  run: (runId: string) => `${API_PREFIX}/runs/${encodeURIComponent(runId)}`,
  runPipeline: (runId: string) => `${routes.run(runId)}/pipeline`,
  runEvents: (runId: string) => `${routes.run(runId)}/events`,
  extraContext: (runId: string) => `${routes.run(runId)}/extra-context`,
  cancel: (runId: string) => `${routes.run(runId)}/cancel`,
  rerun: (runId: string) => `${routes.run(runId)}/rerun`,
  rerunPreview: (runId: string) => `${routes.run(runId)}/rerun/preview`,
  node: (runId: string, path: string) => `${routes.run(runId)}/nodes/${encodeURIComponent(path)}`,
  output: (runId: string, path: string, name: string) => `${routes.node(runId, path)}/output/${encodeURIComponent(name)}`,
  transcript: (runId: string, path: string) => `${routes.node(runId, path)}/transcript`,
  logs: (runId: string, path: string, stream: LogStream) => `${routes.node(runId, path)}/logs/${stream}`,
  context: (runId: string, path: string) => `${routes.node(runId, path)}/context`,
} as const;

/** The multipart field that carries a rerun's JSON body; uploaded files go in {@link RERUN_FILES_FIELD}. */
export const RERUN_REQUEST_FIELD = 'request';
export const RERUN_FILES_FIELD = 'files';

/** A node as the browser shows it: the engine's state plus its user-form label (`build:02/implement`). */
export interface NodeView extends StepRun {
  readonly label: string;
}

/** `GET runs/:id`: a run, its nodes in run order, its branch state, and whether this server owns it (and may cancel it). */
export interface RunView {
  readonly run: Run;
  readonly nodes: readonly NodeView[];
  readonly refs: Refs | null;
  readonly owned: boolean;
}

/** One pipeline file of the project (`GET pipelines`, `POST validate`). */
export interface PipelineEntry {
  /** Relative to the project root, e.g. `pipelines/feature-from-scope.yaml`. */
  readonly path: string;
  readonly valid: boolean;
  /** Present when valid. */
  readonly name?: string;
  readonly description?: string;
  readonly inputs: readonly InputSpec[];
  /** The top-level steps in order (empty when invalid), for a `to` choice. */
  readonly steps: readonly PipelineStepEntry[];
  readonly errors: readonly ValidationError[];
}

/** A top-level step of a pipeline entry. */
export interface PipelineStepEntry {
  readonly id: string;
  readonly kind: 'agent' | 'command' | 'stack';
}

/** `POST validate`. */
export interface ValidateBody {
  readonly path: string;
}

/** `POST runs`: a run request with the pipeline given by path. */
export interface StartRunBody {
  readonly pipeline: string;
  readonly inputs?: Readonly<Record<string, string>>;
  readonly repos?: Readonly<Record<string, string>>;
  readonly to?: string;
}

/**
 * `POST runs/:id/rerun` and `…/rerun/preview`: the rerun request with `from` in user form
 * (`build:03`). Sent as JSON, or as multipart with this JSON in the `request` field and uploaded
 * extra-context files in `files`. `contextFiles` are paths relative to the project root.
 */
export interface RerunBody {
  readonly from: string;
  readonly mode?: RerunMode;
  readonly snapshot?: boolean;
  readonly pipeline?: string;
  readonly inputs?: Readonly<Record<string, string>>;
  readonly to?: string;
  readonly contextTexts?: readonly string[];
  readonly contextFiles?: readonly string[];
}

/** A started run or rerun (`201`). */
export interface StartedRun {
  readonly runId: string;
}

/** `POST runs/:id/cancel`: `force` kills the current step at once instead of letting it stop. */
export interface CancelBody {
  readonly force?: boolean;
}

/** `POST runs/:id/cancel` (`202`). */
export interface CancelResult {
  readonly runId: string;
  readonly cancelled: true;
  readonly force: boolean;
}

/** Any non-2xx answer: `422` carries validation errors, every other status a message. */
export type ApiError =
  | { readonly errors: readonly ValidationError[] }
  | { readonly message: string };

/** `GET …/logs/:stream`; `text` is null when the node wrote nothing to that stream. */
export interface NodeLog {
  readonly stream: LogStream;
  readonly text: string | null;
}

/** `GET …/output/:name`. */
export interface NodeOutput {
  readonly name: string;
  readonly text: string;
}

/** `GET …/context`: a file the engine wrote for the node's context. */
export type NodeContextEntry = ContextFile;

/** `GET runs/:id/pipeline`: the run's snapshot pipeline, or why it no longer loads. */
export type RunPipeline =
  | { readonly valid: true; readonly pipeline: Pipeline }
  | { readonly valid: false; readonly errors: readonly ValidationError[] };

/**
 * A frame of `GET runs/:id/events` (SSE; the frame is the `data`, its `type` the SSE event name).
 * `snapshot` comes first (and again whenever a polled run changes); `event` frames carry the
 * engine event, whose `seq` is also the SSE id; `end` closes the stream.
 */
export type RunStreamFrame =
  | { readonly type: 'snapshot'; readonly view: RunView; readonly seq: number }
  | { readonly type: 'event'; readonly event: EngineEvent }
  | { readonly type: 'end'; readonly status: RunStatus };

/** A frame of `GET events`: the run list, sent first and again whenever a run starts or changes status. */
export interface RunListFrame {
  readonly type: 'runs';
  readonly runs: readonly RunSummary[];
}
