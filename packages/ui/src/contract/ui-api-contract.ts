/**
 * @entity ui-api-contract
 * @holds The wire contract shared by server and browser: the routes, and only the shapes that differ from engine types: run view (run + nodes in run order, each with its user-form label + refs + `owned`, and the pending pause request), pipeline entry (path, name, inputs, valid, validation errors), api error, node log, node output (its text, type and hash), node context entry, the extra context entry as shown (its text or too large), the shown-file limit and the too-large state a file over it is answered with (instead of its text), the raw file route, the start-run body (with `pauseAfter` and `bases`: the base override per git input, by repo name), the branch-list route (`GET /api/repos/branches?path=`) answered with the engine's repo-branches type re-exported, the rerun body (with `pauseAfter`), stream frames (snapshot, event with its sequence number, run-list change, end), the one multiplexed stream (its topics, their key and its frames; the buddy topic keyed by subject key), the review subject, the review base (`?base=` on the two PR review routes, the run review's base offer, each PR summary's resolved base, `base` on a viewer topic and on the buddy's start and messages bodies), the step review list, step provenance, the output review and its bodies, and the Review Buddy's shapes (fix with the steps it concerns, fix draft (code, output or pipeline location) and patch, the fix list as markdown, buddy context (finding, file, symbol, comment, or output and line), conversation entry, buddy view, its bodies and its stream frames, run fixes with a section per PR and per step), and speech (its status, a transcription, the speak body, the rundown body and their limits). Every other shape is the engine's exported type, imported with `import type` and re-exported.
 * @invariant The only module browser code imports for types; it holds type-only imports from the engine and no runtime code from it.
 * @invariant A shape is added here only when the wire differs from the engine type.
 * @dependsOn run, step-run, refs, engine-event, validation-error, rerun-preview-result, run-request, extra-context, pipeline, review-subject, repo-branches, review-base
 */
import type {
  EngineEvent,
  ExtraContextItem,
  InputSpec,
  LogStream,
  Pipeline,
  Refs,
  RerunMode,
  Run,
  RunStatus,
  RunSummary,
  StepRun,
  TranscriptEntry,
  ValidationError,
} from '@limnos/engine';

export type {
  EngineEvent,
  ExtraContextItem,
  InputSpec,
  LogStream,
  Pipeline,
  Refs,
  RepoBranches,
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
  /** `GET`: the branches the repo at `path` offers as a base (relative paths against the project root). */
  branches: (path: string) => `${API_PREFIX}/repos/branches?path=${encodeURIComponent(path)}`,
  runs: () => `${API_PREFIX}/runs`,
  runListEvents: () => `${API_PREFIX}/events`,
  /** The one multiplexed stream a tab holds: every topic it follows on one connection. */
  stream: (topics: readonly StreamTopic[]) => `${API_PREFIX}/stream?${topics.map(t => `${STREAM_TOPIC_PARAM}=${encodeURIComponent(JSON.stringify(t))}`).join('&')}`,
  run: (runId: string) => `${API_PREFIX}/runs/${encodeURIComponent(runId)}`,
  runPipeline: (runId: string) => `${routes.run(runId)}/pipeline`,
  runEvents: (runId: string) => `${routes.run(runId)}/events`,
  extraContext: (runId: string) => `${routes.run(runId)}/extra-context`,
  cancel: (runId: string) => `${routes.run(runId)}/cancel`,
  pause: (runId: string) => `${routes.run(runId)}/pause`,
  resume: (runId: string) => `${routes.run(runId)}/resume`,
  rerun: (runId: string) => `${routes.run(runId)}/rerun`,
  rerunPreview: (runId: string) => `${routes.run(runId)}/rerun/preview`,
  node: (runId: string, path: string) => `${routes.run(runId)}/nodes/${encodeURIComponent(path)}`,
  output: (runId: string, path: string, name: string) => `${routes.node(runId, path)}/output/${encodeURIComponent(name)}`,
  transcript: (runId: string, path: string) => `${routes.node(runId, path)}/transcript`,
  logs: (runId: string, path: string, stream: LogStream) => `${routes.node(runId, path)}/logs/${stream}`,
  context: (runId: string, path: string) => `${routes.node(runId, path)}/context`,
  /** A file a view shows, streamed raw as `text/plain` (for a file too large to show): open it in a new tab. */
  raw: (runId: string, path: string, file: RawFile) => `${routes.node(runId, path)}/raw/${rawSegment(file)}`,
  /** The run's PRs; `base` asks for a review base, without it the server's default applies. */
  review: (runId: string, base?: ReviewBase) => `${routes.run(runId)}/review${baseQuery(base)}`,
  prReview: (runId: string, pr: string, base?: ReviewBase) => `${routes.run(runId)}/review/${encodeURIComponent(pr)}${baseQuery(base)}`,
  steps: (runId: string) => `${routes.run(runId)}/steps`,
  step: (runId: string, path: string) => `${routes.steps(runId)}/${encodeURIComponent(path)}`,
  stepReview: (runId: string, path: string) => `${routes.step(runId, path)}/review`,
  stepComments: (runId: string, path: string) => `${routes.stepReview(runId, path)}/comments`,
  stepComment: (runId: string, path: string, id: string) => `${routes.stepComments(runId, path)}/${encodeURIComponent(id)}`,
  stepOverall: (runId: string, path: string) => `${routes.stepReview(runId, path)}/overall`,
  stepViewed: (runId: string, path: string) => `${routes.stepReview(runId, path)}/viewed`,
  /** A review subject by its subject key: a PR's review (`<repo>`, `<repo>:<n>`) or a step's (`~steps/<path>`). */
  subject: (runId: string, key: string) => {
    const subject = parseSubjectKey(key);
    return subject?.kind === 'step' ? routes.step(runId, subject.path) : routes.prReview(runId, key);
  },
  /** The buddy routes take a subject key; a PR's id is its key, so a PR's routes are as before. */
  buddy: (runId: string, pr: string) => `${routes.subject(runId, pr)}/buddy`,
  buddyEvents: (runId: string, pr: string) => `${routes.buddy(runId, pr)}/events`,
  buddyStart: (runId: string, pr: string) => `${routes.buddy(runId, pr)}/start`,
  buddyMessages: (runId: string, pr: string) => `${routes.buddy(runId, pr)}/messages`,
  buddyStop: (runId: string, pr: string) => `${routes.buddy(runId, pr)}/stop`,
  buddyFinish: (runId: string, pr: string) => `${routes.buddy(runId, pr)}/finish`,
  buddyProposal: (runId: string, pr: string, id: string) => `${routes.buddy(runId, pr)}/proposals/${encodeURIComponent(id)}`,
  buddyFix: (runId: string, pr: string, id: string) => `${routes.buddy(runId, pr)}/fixes/${encodeURIComponent(id)}`,
  buddyFixSave: (runId: string, pr: string, id: string) => `${routes.buddy(runId, pr)}/fixes/${encodeURIComponent(id)}/save`,
  buddyFixesMd: (runId: string, pr: string) => `${routes.buddy(runId, pr)}/fixes.md`,
  /** Every PR's fix list of a run, for Rerun with fixes. */
  runFixes: (runId: string) => `${routes.run(runId)}/fixes`,
  speech: () => `${API_PREFIX}/speech`,
  speechTranscribe: () => `${API_PREFIX}/speech/transcribe`,
  speechSpeak: () => `${API_PREFIX}/speech/speak`,
  speechRundown: () => `${API_PREFIX}/speech/rundown`,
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
  /** A running run that was asked to pause and hasn't yet: it pauses after its current step. A target chosen at launch is `pauseAfter`, not this. */
  readonly pauseRequested: boolean;
  /** A running run's pending target chosen at launch (canonical user form, `build:02`): it pauses once that node has finished. */
  readonly pauseAfter?: string;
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
  /** Base overrides by repo name, any ref git resolves; passed as written, checked by the engine. */
  readonly bases?: Readonly<Record<string, string>>;
  readonly to?: string;
  /** Pause once this node has finished (`step[:slice]`), checked by the engine. */
  readonly pauseAfter?: string;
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
  /** A folder laid out like a snapshot, relative to the project root (a suggested pipeline). */
  readonly pipelineDir?: string;
  readonly inputs?: Readonly<Record<string, string>>;
  readonly to?: string;
  /** Pause once this node has finished (`step[:slice]`), at or after `from` and before `to`. */
  readonly pauseAfter?: string;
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

/** `POST runs/:id/pause`: `cancel` withdraws a pause request the run hasn't acted on yet. */
export interface PauseBody {
  readonly cancel?: boolean;
}

/** `POST runs/:id/pause` (`202`): whether a pause is now requested. The run pauses after its current step. */
export interface PauseAnswer {
  readonly runId: string;
  readonly pauseRequested: boolean;
}

/** Any non-2xx answer: `422` carries validation errors, every other status a message. */
export type ApiError =
  | { readonly errors: readonly ValidationError[] }
  | { readonly message: string };

/**
 * The largest file limnos shows as text (1 MiB). A file over it is never read into a response:
 * the route answers `tooLarge` instead of its text, and the view offers the raw route.
 */
export const MAX_SHOWN_BYTES = 1024 * 1024;

/** A file too large to show: its size and the limit, both in bytes. */
export interface TooLarge {
  readonly bytes: number;
  readonly limit: number;
}

/** A file a view can show, by what the raw route names it: one of a node's files. */
export type RawFile =
  | { readonly kind: 'output'; readonly name: string }
  | { readonly kind: 'log'; readonly stream: LogStream }
  | { readonly kind: 'transcript' }
  /** A file the engine wrote into the node's context folder, by its index in `GET …/context`. */
  | { readonly kind: 'context'; readonly index: number }
  /** The node's instructions file, as the run's snapshot holds it. */
  | { readonly kind: 'instructions' };

/** `?base=<base>` for a review route, or nothing. */
function baseQuery(base: ReviewBase | undefined): string {
  return base === undefined ? '' : `?base=${base}`;
}

function rawSegment(file: RawFile): string {
  switch (file.kind) {
    case 'output':
      return `output/${encodeURIComponent(file.name)}`;
    case 'log':
      return `logs/${file.stream}`;
    case 'context':
      return `context/${file.index}`;
    case 'transcript':
    case 'instructions':
      return file.kind;
  }
}

/** `GET …/logs/:stream`; `text` is null when the node wrote nothing to that stream, and when it is `tooLarge`. */
export interface NodeLog {
  readonly stream: LogStream;
  readonly text: string | null;
  readonly tooLarge?: TooLarge;
}

/** `GET …/output/:name`: its text and hash, or `tooLarge` (then neither: it can't be viewed or commented). */
export type NodeOutput = {
  readonly name: string;
  /** Its type, from the snapshot's output spec (step-review). */
  readonly type: StepOutputType;
} & (
  | {
    readonly text: string;
    /** sha-256 of its bytes (hex), the hash a viewed mark is stamped with. */
    readonly hash: string;
    readonly tooLarge?: undefined;
  }
  | { readonly tooLarge: TooLarge; readonly text?: undefined; readonly hash?: undefined }
);

/** `GET …/context`: a file the engine wrote for the node's context; its text, or `tooLarge`. */
export interface NodeContextEntry {
  readonly label: string;
  readonly path: string;
  readonly text?: string;
  readonly tooLarge?: TooLarge;
}

/** `GET runs/:id/extra-context`: an entry with its text, or (a file copy over the shown limit) `tooLarge` instead. */
export interface ShownExtraContextItem extends ExtraContextItem {
  readonly tooLarge?: TooLarge;
}

/** `GET …/transcript`: the node's transcript entries, or `tooLarge` when its file is over the limit. */
export type NodeTranscript = readonly TranscriptEntry[] | { readonly tooLarge: TooLarge };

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

/**
 * One topic of `GET stream`: the run list, one run (resumed after the `after` event when given,
 * so a reconnect skips the snapshot), one review subject's buddy (`pr` is its subject key: a PR's
 * id as before, or `~steps/<path>`, see {@link subjectKey}), or one PR's dyffle page changes.
 */
export type StreamTopic =
  | { readonly kind: 'runs' }
  | { readonly kind: 'run'; readonly runId: string; readonly after?: number }
  | { readonly kind: 'buddy'; readonly runId: string; /** The subject key. */ readonly pr: string }
  | { readonly kind: 'viewer'; readonly runId: string; readonly pr: string; /** The review base the page shows; the run's default when absent. */ readonly base?: ReviewBase };

/** The query parameter of `GET stream`, once per topic, each a JSON {@link StreamTopic}. */
export const STREAM_TOPIC_PARAM = 't';
/** The most topics one stream follows. */
export const MAX_STREAM_TOPICS = 8;

/** What names a topic in the frames: the same for the same subject, whatever its `after`. */
export function streamTopicKey(topic: StreamTopic): string {
  switch (topic.kind) {
    case 'runs':
      return 'runs';
    case 'run':
      return `run:${topic.runId}`;
    case 'buddy':
      return `${topic.kind}:${topic.runId}:${topic.pr}`;
    case 'viewer':
      // The base is part of a viewer topic: "checks ready" under one base reaches only the page showing it.
      return `${topic.kind}:${topic.runId}:${topic.pr}${topic.base !== undefined ? `:${topic.base}` : ''}`;
  }
}

/**
 * The SSE frames of `GET stream`. `frame`: a topic's own frame, `event` being its SSE event name
 * there (a {@link RunStreamFrame}, {@link RunListFrame} or {@link BuddyFrame} as `data`; for a
 * viewer topic dyffle's live event, `status`, `views` or `review`, and its data). `closed`: the
 * topic has nothing more to send (a run that ended) or doesn't exist (`missing`).
 */
export type StreamFrame =
  | { readonly type: 'frame'; readonly topic: string; readonly event: string; readonly data: unknown }
  | { readonly type: 'closed'; readonly topic: string; readonly missing: boolean };

// ---- review (dyffle) --------------------------------------------------------------------------

/**
 * How far the dyffle checks of a PR are. `indexing`: running in the background (the plain diff is
 * there already); `ready`: symbols and findings are in; `failed`: dyffle could not analyse it (the
 * plain diff stays); `unsupported`: not a NestJS or Vue project, so a plain diff only.
 */
export type ReviewChecksStatus = 'indexing' | 'ready' | 'failed' | 'unsupported';

/** Progress of an indexing job: the base index (cached once per repo and base commit), then the change. */
export interface ReviewProgress {
  readonly phase: 'queued' | 'base' | 'change';
  /** Files indexed so far in this phase, when dyffle reports it. */
  readonly done?: number;
  readonly total?: number;
}

export interface ReviewChecks {
  readonly status: ReviewChecksStatus;
  /** While `indexing`. */
  readonly progress?: ReviewProgress;
  /** Why it is `failed` or `unsupported`. */
  readonly message?: string;
}

/** Counts per check, for the Checks tab and the summary strip; present once checks are `ready`. */
export interface ReviewCheckCounts {
  readonly symbols: { readonly added: number; readonly modified: number; readonly removed: number };
  readonly brokenReferences: number;
  /** Signature changes with callers outside the run. */
  readonly signatureChanges: number;
  /** New module dependencies plus new module and file cycles. */
  readonly moduleDependencies: number;
  readonly affectedRoutes: number;
  /** Changed symbols no test reaches. */
  readonly untested: number;
  /** What needs a look: broken references, signature changes with outside callers, new cycles. */
  readonly needsLook: number;
}

/** The slice whose branch is a PR's head. */
export interface PrSlice {
  /** 1-based position in the slice list. */
  readonly index: number;
  /** The slice key, e.g. `02-auth-api`. */
  readonly key: string;
  readonly id: string;
  readonly title?: string;
}

/**
 * One PR of a run. In a repo with slice branches, one per slice in stack order: slice n's branch
 * (`headBranch` at `headSha`) against slice n−1's head (`base` at `baseSha`), the first slice
 * against the commit the run started at. In a repo without slices, the run's base to the run branch.
 */
export interface PrSummary {
  /** Stable within a run: `<repo>` for a repo without slices, `<repo>:<slice index>` for a slice's PR (`api:2`). */
  readonly id: string;
  readonly repo: string;
  readonly slice?: PrSlice;
  /** The branch the PR is compared with: the previous slice's branch, else the base branch the run started from (`main`). */
  readonly base: string;
  readonly baseSha: string;
  readonly headBranch: string;
  readonly headSha: string;
  /** The run is still running: this is what is committed so far. */
  readonly partial: boolean;
  readonly commits: number;
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
  /** Storage paths of the nodes that made commits in this repo, in run order. */
  readonly steps: readonly string[];
  readonly checks: ReviewChecks;
  readonly counts?: ReviewCheckCounts;
  /** Where dyffle's own pages for this PR are: frame one of them (see {@link PrViewerPaths}). */
  readonly viewer?: PrViewerPaths;
  /** The base this summary was made against: `base` and `baseSha` above are its branch and commit. */
  readonly resolvedBase: ResolvedReviewBase;
}

/**
 * @entity review-base
 * @holds Which base a run's PRs are compared against in the review, as a view parameter: `run` (the run's own base: a PR against the run's base commit, slice n against slice n−1's head; today's diff, shown as "vs main" with the run's base ref) or `parent` (the parent run's result: each PR against the parent's tip for the same repo, or for a slice PR the parent's slice with the same slice id; shown as "vs patch branch"). Per run it has an offer: whether `parent` is offered (only for a rerun whose parent's refs can be read), the default (`parent` for a patch rerun, `run` otherwise), and the parent's id and mode. Per PR it has a resolved base: the base asked for, the base used, its commit SHA and short label, and a fallback reason when `parent` fell back to the run base (`new-slice`: the parent has no slice with this id; `new-repo`: the parent has no such repo; `parent-gone`: the parent's commit is no longer in the repository) or to the parent's plain slice tip (`parent-conflict`: the parent's slice couldn't be replayed onto this run's previous slice). A slice PR under `parent` is compared with the parent's same slice replayed onto this run's previous slice (or, for the first slice, onto this run's base), so it shows only its own change.
 * @invariant Never part of a PR's id, its stable key, a subject key or a review folder: comments, viewed marks, the buddy's conversation and the fix list are one set per PR whichever base is shown.
 * @invariant The parent base is always the direct parent run, never an ancestor further up the chain.
 * @invariant A parent base is taken from the SHA the parent's refs recorded, never from its branch name, so a deleted branch doesn't matter while the commit exists.
 * @invariant A run without a parent offers only `run`, and the review shows no toggle.
 * @invariant A step subject has no base: the toggle and the base apply only to PRs.
 * @dependsOn refs, run
 */
export type ReviewBase = 'run' | 'parent';

/** @entity review-base */
export const REVIEW_BASES: readonly ReviewBase[] = ['run', 'parent'];

/** @entity review-base */
export function isReviewBase(value: unknown): value is ReviewBase {
  return value === 'run' || value === 'parent';
}

/**
 * Why a PR asked for `parent` shows the run base: the slice or the repo is new in this run, or the
 * parent's commit is no longer in the repository; or (`parent-conflict`, still `used: 'parent'`) why
 * a slice PR shows the parent's plain slice tip: its change couldn't be replayed onto this run's
 * previous slice, so the diff also holds the earlier slices' changes.
 * @entity review-base
 */
export type ReviewBaseFallback = 'new-slice' | 'new-repo' | 'parent-gone' | 'parent-conflict';

/**
 * The bases a run's review offers. `offered` is whether `parent` is (a rerun whose parent's record
 * and refs can be read); `default` is what a request without a base gets; `parent` is present for a
 * rerun, with its mode (`reforge` when the run record has none).
 * @entity review-base
 */
export interface ReviewBaseOffer {
  readonly offered: boolean;
  readonly default: ReviewBase;
  readonly parent?: { readonly id: string; readonly mode: RerunMode };
}

/**
 * One PR's base under a review base: `asked` the base asked for (the default applied), `used` the
 * one it got (`run` when `parent` fell back, with the reason in `fallback`), its commit and label
 * ("vs patch branch", "vs parent run", "vs main"). Under `parent` a later slice's commit is
 * synthetic: the parent's same slice replayed onto this run's previous slice (no branch holds it).
 * @entity review-base
 */
export interface ResolvedReviewBase {
  readonly asked: ReviewBase;
  readonly used: ReviewBase;
  readonly sha: string;
  readonly label: string;
  readonly fallback?: ReviewBaseFallback;
}

/**
 * The paths (on this server, outside `/api`) of dyffle's pages for one PR: `diff` the GitHub-style
 * "Files changed" view (the default; the installed dyffle has no line comments in it), `classic` the
 * folder map, where a line takes comments. They hold a
 * secret token, so only the UI knows them. Frame one in an `<iframe sandbox="allow-scripts
 * allow-forms">`: the page sends a sandbox CSP itself and talks only to its own folder. The pages
 * link to each other, so the user can switch inside the frame.
 */
export interface PrViewerPaths {
  readonly diff: string;
  readonly classic: string;
}

/** `GET runs/:id/review`: the PRs of a run, repo by repo in the run's repo order, slices in stack order. */
export interface RunReview {
  readonly runId: string;
  /** The run's base offer and the base these PRs are shown against. */
  readonly base: ReviewBaseOffer & { readonly shown: ReviewBase };
  readonly runStatus: RunStatus;
  readonly partial: boolean;
  readonly prs: readonly PrSummary[];
}

/** A diff line: `o` is its line number on the base side, `n` on the head side. */
export interface ReviewDiffLine {
  readonly t: '+' | '-' | ' ';
  readonly text: string;
  readonly o?: number;
  readonly n?: number;
}

export interface ReviewHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly ReviewDiffLine[];
  /** The nodes (storage paths) that made the changed lines of this hunk, in run order. */
  readonly steps: readonly string[];
}

/** A commit of the PR and the node that made it (`null`: none the run recorded, e.g. a step's stray commit). */
export interface ReviewCommit {
  readonly sha: string;
  readonly subject: string;
  readonly step: string | null;
}

/** A node that made commits in this PR. */
export interface ReviewStep {
  /** Storage path, e.g. `build/02-auth-api/implement`. */
  readonly path: string;
  /** User form, e.g. `build:02/implement`. */
  readonly label: string;
  readonly kind: StepRun['kind'];
  readonly status: StepRun['status'];
  /** The slice's title, for a sub-step of a stack. */
  readonly sliceTitle?: string;
  /** Its commits in this repo, oldest first. */
  readonly commits: readonly string[];
}

/** Another symbol a finding names. */
export interface ReviewSymbolRef {
  /** dyffle node id: `<file>#<Class>.<member>`, `<file>#<name>` or `<file>`. */
  readonly id: string;
  readonly name: string;
  readonly file: string;
  /** 1-based start line, when the symbol still exists. */
  readonly line?: number;
}

export type ReviewSeverity = 'warn' | 'ok' | 'info';

/** A dyffle finding about one changed symbol. */
export type ReviewFinding =
  | { readonly kind: 'broken-reference'; readonly severity: 'warn'; readonly callers: readonly ReviewSymbolRef[]; readonly maybeRenamedTo?: string }
  | {
    readonly kind: 'signature';
    readonly severity: 'warn' | 'info';
    readonly before?: string;
    readonly after?: string;
    readonly callersOutside: readonly ReviewSymbolRef[];
    readonly callersInRun: readonly ReviewSymbolRef[];
  }
  | { readonly kind: 'route'; readonly severity: 'info'; readonly route: string; readonly via: readonly ReviewSymbolRef[] }
  | { readonly kind: 'tests'; readonly severity: 'ok'; readonly testFiles: readonly string[] }
  | { readonly kind: 'untested'; readonly severity: 'warn' };

/** A dyffle finding about the repo as a whole. */
export type ReviewRepoFinding =
  | { readonly kind: 'module-dependency'; readonly severity: 'info'; readonly from: string; readonly to: string; readonly via: 'module-import' | 'file-import'; readonly forwardRef?: boolean }
  | { readonly kind: 'module-cycle'; readonly severity: 'warn'; readonly modules: readonly string[] }
  | { readonly kind: 'file-cycle'; readonly severity: 'warn'; readonly files: readonly string[] };

export type ReviewChangeStatus = 'added' | 'modified' | 'removed';

/** A changed symbol (dyffle node) with its slice of the diff. */
export interface ReviewSymbol {
  readonly id: string;
  readonly name: string;
  /** dyffle's node kind: class, method, function, file, route, test, … */
  readonly kind: string;
  /** The containing class's id, for members. */
  readonly parent?: string;
  /** The module (folder of its `*.module.ts`, or a folder group). */
  readonly module: string;
  readonly status: ReviewChangeStatus;
  /** 1-based line range on the head side (for a removed symbol: on the base side). */
  readonly range: readonly [number, number];
  /** The route the symbol itself serves, e.g. `GET /orders/:id`. */
  readonly route?: string;
  readonly hunks: readonly ReviewHunk[];
  readonly steps: readonly string[];
  readonly findings: readonly ReviewFinding[];
}

export interface ReviewFile {
  readonly path: string;
  /** For a rename. */
  readonly oldPath?: string;
  readonly status: 'added' | 'modified' | 'removed' | 'renamed';
  readonly binary: boolean;
  readonly additions: number;
  readonly deletions: number;
  /** The nodes that made this file's changes, in run order. */
  readonly steps: readonly string[];
  /** The whole file's diff. */
  readonly hunks: readonly ReviewHunk[];
  /** Its changed symbols (dyffle); empty unless checks are `ready`, or when dyffle didn't index the file. */
  readonly symbols: readonly ReviewSymbol[];
  /** A .vue file's changed `<template>` / `<style>` blocks, which belong to no symbol. */
  readonly sections?: readonly { readonly name: 'template' | 'style'; readonly hunks: readonly ReviewHunk[] }[];
}

/** `GET runs/:id/review/:pr`: the full review data of one PR. Files are sorted by path (code point order, as git lists them). */
export interface PrReview {
  readonly runId: string;
  readonly runStatus: RunStatus;
  readonly summary: PrSummary;
  readonly steps: readonly ReviewStep[];
  readonly commits: readonly ReviewCommit[];
  readonly files: readonly ReviewFile[];
  /** Repo-level dyffle findings; empty unless checks are `ready`. */
  readonly findings: readonly ReviewRepoFinding[];
}

// ---- review subjects and step outputs ---------------------------------------------------------

/**
 * @entity review-subject
 * @holds What one review is about: a PR (its id and its stable key, see pr-review) or a step (one node's step-path in storage form, and its user-form label); and its subject key: a PR's stable key as today, `~steps/<storage path>` for a step. It parses and formats keys, and gives each key's folder segment under the run's reviews folder.
 * @invariant A PR subject's key, folder and stream topic key are exactly today's, so existing reviews load unchanged.
 * @invariant A step key never equals a PR key: a PR key starts with a repo name, which is kebab-case and never starts with `~`.
 * @invariant Only review-subject parses or formats subject keys (r29).
 * @dependsOn step-path
 */
export type SubjectRef =
  | { readonly kind: 'pr'; /** The PR's stable key (`auth`, `auth:2`), see {@link PrSummary.id}. */ readonly pr: string }
  | { readonly kind: 'step'; /** The node's storage step-path, e.g. `build/02-auth-api/implement`. */ readonly path: string };

/**
 * A subject as the server names it: a PR with its current id, a step with its user-form label
 * (`build:02/implement`), which the server adds (the contract has no step-path codec).
 * @entity review-subject
 */
export type ReviewSubject =
  | { readonly kind: 'pr'; readonly pr: string; readonly id: string }
  | { readonly kind: 'step'; readonly path: string; readonly label: string };

/** The prefix of a step subject's key, and the folder that holds the run's step reviews. */
const STEP_SUBJECTS = '~steps';

/**
 * The subject key: a PR's stable key as it is, `~steps/<storage path>` for a step.
 * @entity review-subject
 */
export function subjectKey(subject: SubjectRef): string {
  return subject.kind === 'pr' ? subject.pr : `${STEP_SUBJECTS}/${subject.path}`;
}

/**
 * Which subject a key names; undefined for '' or a `~steps/` key without a path.
 * @entity review-subject
 */
export function parseSubjectKey(key: string): SubjectRef | undefined {
  if (key === '') {
    return undefined;
  }
  if (key.startsWith('~')) {
    const path = key.startsWith(`${STEP_SUBJECTS}/`) ? key.slice(STEP_SUBJECTS.length + 1) : '';
    return path === '' ? undefined : { kind: 'step', path };
  }
  return { kind: 'pr', pr: key };
}

/**
 * The folder segments of a subject's review under `<reviews>/<run-id>/`, each URL-encoded: `[<pr-key>]`
 * for a PR (today's folder), `['~steps', <storage path>]` for a step.
 * @entity review-subject
 */
export function subjectFolder(subject: SubjectRef): readonly string[] {
  return subject.kind === 'pr' ? [encodeURIComponent(subject.pr)] : [STEP_SUBJECTS, encodeURIComponent(subject.path)];
}

/**
 * The subject a run's review folder belongs to, from its segments; undefined for any other folder.
 * @entity review-subject
 */
export function subjectOfFolder(segments: readonly string[]): SubjectRef | undefined {
  const decoded = segments.map(segment => safeDecode(segment));
  if (decoded.some(segment => segment === undefined || segment === '')) {
    return undefined;
  }
  const [first, second] = decoded as string[];
  if (segments.length === 1 && first !== undefined && !first.startsWith('~')) {
    return { kind: 'pr', pr: first };
  }
  if (segments.length === 2 && first === STEP_SUBJECTS && second !== undefined) {
    return { kind: 'step', path: second };
  }
  return undefined;
}

function safeDecode(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/**
 * The type of a step output: its declared `type` (`md`, `json`, `slices`), `text` for an untyped
 * one, `summary` for an agent's implicit final message (shown and commented on like md).
 */
export type StepOutputType = 'md' | 'json' | 'slices' | 'text' | 'summary';

/** Which output types take line comments. */
export const COMMENTABLE_OUTPUT_TYPES: readonly StepOutputType[] = ['md', 'summary'];

/** One output of a listed node. */
export interface StepOutputEntry {
  readonly name: string;
  readonly type: StepOutputType;
  /** The node recorded it and it can be read. */
  readonly exists: boolean;
  /** sha-256 of its bytes (hex), when it exists. */
  readonly hash?: string;
  /** Its size in bytes, when it exists. */
  readonly size?: number;
  /** Set when it is over the shown limit: it can't be opened as text, viewed or commented. */
  readonly tooLarge?: TooLarge;
  /** Marked viewed at its current hash. */
  readonly viewed: boolean;
  /** Line comments on it. */
  readonly comments: number;
}

/**
 * One listed node of the Steps group.
 * @entity step-review-list
 */
export interface StepReviewNode {
  readonly type: 'node';
  /** Storage step-path. */
  readonly path: string;
  /** User form, e.g. `build:02/implement`. */
  readonly label: string;
  readonly kind: 'agent' | 'command';
  readonly status: StepRun['status'];
  /** Declared outputs in order, then `summary` for an agent node. */
  readonly outputs: readonly StepOutputEntry[];
  /** Fixes the step's review has logged. */
  readonly fixes: number;
}

/**
 * One slice of a listed stack: its finished sub-steps with outputs.
 * @entity step-review-list
 */
export interface StepReviewSlice {
  /** The slice key, e.g. `02-auth-api`. */
  readonly key: string;
  /** User form of the slice, e.g. `build:02`. */
  readonly label: string;
  readonly title?: string;
  readonly nodes: readonly StepReviewNode[];
}

/**
 * A stack of the Steps group: its slices in stack order.
 * @entity step-review-list
 */
export interface StepReviewStack {
  readonly type: 'stack';
  readonly path: string;
  readonly label: string;
  readonly status: StepRun['status'];
  readonly slices: readonly StepReviewSlice[];
}

/**
 * @entity step-review-list
 * @holds The wire shape of a run's Steps group: per listed node in run order (stack sub-steps under their stack and slice) its step-path, user label, kind and status, and per output (declared ones, plus `summary` for an agent node) its name, type, whether it exists, its hash and size, viewed, the line comment count and the step's fix count; plus the run's outputs progress (viewed of present: the outputs that exist and are within the shown limit).
 * @invariant A command node is listed only when it declares outputs; an agent node always (its summary).
 * @dependsOn ui-api-contract, step-path, output-spec, step-run
 */
export interface StepReviewList {
  readonly runId: string;
  readonly entries: readonly (StepReviewNode | StepReviewStack)[];
  /** Outputs marked viewed at their current hash, of the outputs that exist and are within the shown limit (only those can be viewed). Never part of the reviewed badge. */
  readonly progress: { readonly viewed: number; readonly present: number };
}

/** A later node that reads an output, how, and the PRs whose changes it made. */
export interface StepOutputReader {
  readonly path: string;
  readonly label: string;
  /** `foreach`: a stack's slice list. */
  readonly how: 'context' | 'template' | 'foreach';
  /** Ids of the PRs this node made commits in. */
  readonly prs: readonly string[];
}

/** A file of the node's context bundle; `text` (or `tooLarge`) only for files the engine wrote, with `index` for the raw route. */
export interface ProvenanceContextFile {
  readonly label: string;
  readonly path: string;
  readonly text?: string;
  readonly tooLarge?: TooLarge;
  /** Its index among the engine-written files (`RawFile` `context`). */
  readonly index?: number;
}

/**
 * @entity step-provenance
 * @holds How one node's outputs were made, for the How it was made tab and the step buddy: the prompt as written in the pipeline snapshot (unrendered, so marked as written), the instructions file (path and text), the context bundle (label, path, and the text of files the engine wrote), model, tools, permission mode and max turns, cost, turns and duration, per output the later nodes that read it and how (context or template) with the PR ids whose changes they made, and the transcript's address.
 * @invariant Read through the engine's public API only; nothing in it is written by the UI.
 * @dependsOn ui-api-contract, step-run, step-path
 */
export interface StepProvenance {
  readonly runId: string;
  readonly path: string;
  readonly label: string;
  readonly kind: 'agent' | 'command';
  readonly status: StepRun['status'];
  /**
   * The prompt (agent) as the step definition in the run's snapshot writes it, its `{{…}}` not
   * rendered: the transcript doesn't hold the prompt as sent. Always with `promptAsWritten`.
   */
  readonly prompt?: string;
  /** Says `prompt` is the prompt as written, not as sent. */
  readonly promptAsWritten?: true;
  /** The command as written in the pipeline (command). */
  readonly command?: string;
  /** The instructions file: as written in the pipeline, and its text as the run used it. */
  readonly instructions?: { readonly path: string; readonly text?: string; readonly tooLarge?: TooLarge };
  readonly context: readonly ProvenanceContextFile[];
  readonly model?: string;
  readonly tools?: readonly string[];
  readonly permissionMode?: string;
  readonly maxTurns?: number;
  readonly costUsd?: number;
  readonly turns?: number;
  readonly durationMs?: number;
  /** For a reused node: the run it came from. */
  readonly reusedFrom?: string;
  readonly outputs: readonly { readonly name: string; readonly type: StepOutputType; readonly readers: readonly StepOutputReader[] }[];
  /** Where its transcript is: the node's storage path (`routes.transcript(runId, path)`). */
  readonly transcript: string;
}

/** One line comment on a step output. */
export interface OutputLineComment {
  readonly id: string;
  readonly output: string;
  /** 1-based line of the output's source text. */
  readonly line: number;
  readonly text: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * The user's review of one step's outputs, as the browser gets it: its line comments, the step's
 * overall comment and the outputs marked viewed at their current hash.
 */
export interface OutputReview {
  readonly path: string;
  readonly comments: readonly OutputLineComment[];
  readonly overall: string;
  /** Names of the outputs whose viewed mark holds (set at the output's current hash). */
  readonly viewed: readonly string[];
}

/** `POST …/steps/:path/review/comments`. */
export interface OutputCommentBody {
  readonly output: string;
  readonly line: number;
  readonly text: string;
}

/** `PATCH …/steps/:path/review/comments/:cid`. */
export interface OutputCommentPatch {
  readonly text: string;
}

/** `PUT …/steps/:path/review/overall`. */
export interface OutputOverallBody {
  readonly text: string;
}

/** `PUT …/steps/:path/review/viewed`: the server stamps the mark with the output's current hash (r33). */
export interface OutputViewedBody {
  readonly output: string;
  readonly viewed: boolean;
}

// ---- review buddy -----------------------------------------------------------------------------

/** Must fix before merging, or nice to have. */
export type FixPriority = 'must' | 'nice';

/** A node that made the code a fix points at. */
export interface FixStep {
  /** Storage path, e.g. `build/02-auth-api/implement`. */
  readonly path: string;
  /** User form, e.g. `build:02/implement`. */
  readonly label: string;
}

/**
 * Where a fix points, as far as it is known: in a PR a file, a symbol in it, a line on the head
 * side; in a step's review an output of the step and a line of its source text.
 */
export interface FixLocation {
  readonly file?: string;
  /** The symbol's name as shown, e.g. `OrdersService.create`. */
  readonly symbol?: string;
  /** 1-based line: on the head side of `file`, or of `output`'s source text. */
  readonly line?: number;
  /** An output fix: the name of the step's output it points at (`plan`, `summary`). */
  readonly output?: string;
}

/** A code fix changes the PR's code; a pipeline fix changes the pipeline the run ran. */
export type FixKind = 'code' | 'pipeline';

/**
 * The change a pipeline fix proposes: a unified diff against one file of the run's pipeline as the
 * run used it (its snapshot copy). Applied in list order (PR by PR, in the run's PR order), every
 * logged one makes the suggested pipeline a Reforge runs with.
 */
export interface PipelineChange {
  /** `pipeline.yaml`, or a file it references by its path as written (`context/implement.md`). */
  readonly target: string;
  /** The step it concerns: a step id, a stack's sub-step's included. */
  readonly step: string;
  /** A unified diff of `target` (`--- a/<target>`, `+++ b/<target>`, hunks). */
  readonly diff: string;
}

/** What a fix says: where, what's wrong, the fix, and how much it matters. */
export interface FixDraft extends FixLocation {
  readonly problem: string;
  /** What to change; for a pipeline fix, the change in one line (the diff says it exactly). */
  readonly fix: string;
  readonly priority: FixPriority;
  /** `pipeline` when it has a {@link PipelineChange}; absent (or `code`) for a code fix. */
  readonly kind?: FixKind;
  /** A pipeline fix's change; a pipeline fix has no file, symbol or line. */
  readonly pipeline?: PipelineChange;
}

/** One agreed fix of a review subject's fix list. */
export interface ReviewFix extends FixDraft {
  /** `f1`, `f2`, …: stable, never reused within a fix list. */
  readonly id: string;
  /** The PR it was logged in (its id now, see {@link PrSummary.id}); '' for a step's fix. */
  readonly pr: string;
  /** That PR's repo; '' for a step's fix. */
  readonly repo: string;
  /**
   * The steps it concerns, set by the server: for a code fix the nodes that made the code it points
   * at (symbol, else line, else file), in run order; for an output fix the node that wrote the
   * output; for a pipeline fix the top-level step it changes (a sub-step's stack).
   */
  readonly steps: readonly FixStep[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** `PATCH …/buddy/fixes/:id`: the fields to change; a location field set to null is cleared. */
export interface FixPatch {
  readonly file?: string | null;
  readonly symbol?: string | null;
  readonly line?: number | null;
  readonly output?: string | null;
  readonly problem?: string;
  readonly fix?: string;
  readonly priority?: FixPriority;
  /** A pipeline fix's change: the fields given replace the fix's (checked again before they're kept). */
  readonly pipeline?: Partial<PipelineChange>;
}

/**
 * What a message is about, beyond the subject itself (the buddy knows its PR or step, and reads the
 * user's comments on it with every turn they changed): sent with a message. A PR's message names a
 * file, symbol, dyffle comment or finding; a step's an output, a line of it or an output comment.
 */
export interface BuddyContext {
  readonly file?: string;
  /** dyffle node id of a symbol. */
  readonly symbol?: string;
  /** The id of one of the user's comments on this subject (a dyffle comment `c1`, or an output comment): the message is about it. */
  readonly comment?: string;
  /** A finding the user asked about, in words. */
  readonly finding?: string;
  /** A step's output, by name. */
  readonly output?: string;
  /** A 1-based line of that output's source text. */
  readonly line?: number;
}

/**
 * One item of a buddy conversation. `proposal` is a fix the buddy proposes, shown as a card with
 * Log fix / No change; `note` is something that happened (a fix logged, edited or removed);
 * `done` closes the review, and the browser shows the whole fix list under it.
 */
export type BuddyEntry =
  /** `voice`: the user said it (transcribed), rather than typed it. */
  | { readonly kind: 'user'; readonly id: string; readonly at: string; readonly text: string; readonly context?: BuddyContext; readonly voice?: true }
  | { readonly kind: 'buddy'; readonly id: string; readonly at: string; readonly text: string }
  | {
    readonly kind: 'proposal';
    readonly id: string;
    readonly at: string;
    readonly draft: FixDraft;
    readonly state: 'pending' | 'logged' | 'declined';
    /** The fix it became, once logged. */
    readonly fixId?: string;
    /** Why Log fix was refused (a pipeline fix whose diff no longer applies, or that breaks the pipeline). */
    readonly error?: string;
  }
  | { readonly kind: 'note'; readonly id: string; readonly at: string; readonly text: string }
  | { readonly kind: 'done'; readonly id: string; readonly at: string; readonly summary: string };

/** `thinking`: a turn runs, no text yet; `streaming`: reply text is arriving; `error`: the last turn failed. */
export type BuddyStatus = 'idle' | 'thinking' | 'streaming' | 'error';

/** `GET runs/:id/review/:pr/buddy` or `GET runs/:id/steps/:path/buddy`: one subject's buddy conversation and fix list. */
export interface BuddyView {
  readonly runId: string;
  /** What it reviews: the PR with its id now, or the step with its user-form label. */
  readonly subject: ReviewSubject;
  /** The PR's id now ('' for a step); a buddy opened as `<repo>` follows the repo's first PR once it is `<repo>:<n>`. */
  readonly pr: string;
  /** The PR's repo ('' for a step). */
  readonly repo: string;
  /** The PR's title (`a · 2. API` for a slice's PR, else the repo), or the step's user form. */
  readonly title: string;
  readonly status: BuddyStatus;
  /** Why the last turn failed, while `error`. */
  readonly error?: string;
  /** Oldest first; a reply still streaming is in it with the text so far. */
  readonly entries: readonly BuddyEntry[];
  readonly fixes: readonly ReviewFix[];
  /** The buddy finished the review (the user said they're done); a new message reopens it. */
  readonly done: boolean;
  /** How many line comments the user made on this subject (in dyffle's diff view, or on the step's outputs): the buddy reads them. */
  readonly comments: number;
}

/**
 * `GET …/buddy/fixes.md`: the PR's fix list as the markdown a rerun gets as extra context (the
 * review's `fixes.md`), and the absolute path of that file when the server keeps one.
 */
export interface FixesMarkdown {
  readonly markdown: string;
  readonly file?: string;
}

/** One PR's part of {@link RunFixes}. */
export interface RunFixesPr {
  readonly pr: string;
  readonly repo: string;
  readonly title: string;
  readonly fixes: readonly ReviewFix[];
  /** The review of this PR is finished. */
  readonly done: boolean;
  /** The buddy of this PR has a conversation at all. */
  readonly started: boolean;
}

/** One step's part of {@link RunFixes}. */
export interface RunFixesStep {
  /** Storage step-path. */
  readonly path: string;
  /** User form, e.g. `build:02/implement`. */
  readonly label: string;
  readonly fixes: readonly ReviewFix[];
  /** The review of this step is finished. */
  readonly done: boolean;
  /** The buddy of this step has a conversation at all. */
  readonly started: boolean;
}

/**
 * `GET runs/:id/fixes`: the fix lists of every PR and every started step of a run, as one markdown
 * (what Rerun with fixes gets as extra context), the path of that file, and each list: the PRs in
 * the run's PR order, the steps in run order.
 */
export interface RunFixes extends FixesMarkdown {
  readonly runId: string;
  readonly prs: readonly RunFixesPr[];
  readonly steps: readonly RunFixesStep[];
  /** With at least one pipeline fix: the suggested pipeline a Reforge runs with. */
  readonly suggestedPipeline?: SuggestedPipeline;
}

/**
 * The run's pipeline snapshot with every logged pipeline fix applied, written as a folder laid out
 * like a snapshot (`.limnos/reviews/<run>/suggested-pipeline/`), for `limnos rerun --pipeline-dir`.
 */
export interface SuggestedPipeline {
  /** The folder, relative to the project root: the rerun's `pipelineDir`. */
  readonly dir: string;
  /** How many pipeline fixes are in it. */
  readonly fixes: number;
  /** The steps the fixes concern, as top-level step ids (a sub-step's stack), in pipeline order. */
  readonly steps: readonly string[];
  /** Every changed file's diff against the snapshot, one after the other. */
  readonly diff: string;
  /** Why it couldn't be built (a diff that no longer applies, an invalid result); then no `dir` is usable. */
  readonly error?: string;
}

/** `POST …/buddy/fixes/:id/save`: the project file a pipeline fix was written into, relative to the project root. */
export interface SavedFix {
  readonly file: string;
}

/** `POST …/buddy/messages`. */
export interface BuddyMessageBody {
  readonly text: string;
  readonly context?: BuddyContext;
  /** The user said it: the entry is marked as spoken. */
  readonly voice?: boolean;
  /** The review base the PR is shown against; ignored for a step subject. */
  readonly base?: ReviewBase;
}

/** `POST …/buddy/start`: greets with a summary of the PR, once. */
export interface BuddyStartBody {
  readonly context?: BuddyContext;
  /** The review base the PR is shown against; ignored for a step subject. */
  readonly base?: ReviewBase;
}

/** `POST …/buddy/proposals/:id`: the user's answer to a fix card. */
export interface BuddyDecisionBody {
  readonly decision: 'log' | 'decline';
}

/**
 * `GET …/buddy/events` frames. `snapshot` first (the whole view), then: `entry` adds or replaces
 * an entry by id; `delta` appends reply text to the entry with that id (creating a buddy entry when
 * it isn't there yet); `status`; `fixes` (the whole list and the done flag); `comments` (the user
 * saved their comments: how many there are now, and for a step its output review).
 */
export type BuddyFrame =
  | { readonly type: 'snapshot'; readonly view: BuddyView }
  | { readonly type: 'entry'; readonly entry: BuddyEntry }
  | { readonly type: 'delta'; readonly entryId: string; readonly text: string }
  | { readonly type: 'status'; readonly status: BuddyStatus; readonly error?: string }
  | { readonly type: 'fixes'; readonly fixes: readonly ReviewFix[]; readonly done: boolean }
  /** For a step, `review` is its whole output review as saved now (comments, overall, viewed). */
  | { readonly type: 'comments'; readonly count: number; readonly review?: OutputReview };

// ---- speech -----------------------------------------------------------------------------------

/** `GET speech`: what voice the server offers. Each is false unless its service is configured and answers. */
export interface SpeechStatus {
  /** Speech to text: `POST speech/transcribe` works. */
  readonly transcribe: boolean;
  /** Text to speech: `POST speech/speak` works. */
  readonly speak: boolean;
  /** Spoken rundowns: `POST speech/rundown` works. Never true without `speak`. */
  readonly rundown: boolean;
}

/** `POST speech/transcribe` (the recording as the body, its type as `content-type`): what was heard; '' for nothing. */
export interface TranscriptionResult {
  readonly text: string;
}

/** `POST speech/speak`: the text to read aloud; answered with the audio bytes. */
export interface SpeakBody {
  readonly text: string;
}

/**
 * `POST speech/rundown`: one finished buddy reply to turn into a short spoken rundown; answered with
 * the rundown as a `text/plain` stream. `asked` is the user's message it answers, `earlier` what was
 * said aloud before it in the same turn.
 */
export interface RundownBody {
  readonly reply: string;
  readonly asked?: string;
  readonly earlier?: string;
}

/** The longest recording `POST speech/transcribe` takes: far more than a message needs. */
export const MAX_SPEECH_BYTES = 25 * 1024 * 1024;
/** The most text one `POST speech/speak` reads; the browser sends a reply sentence by sentence. */
export const MAX_SPEAK_CHARS = 4000;
/** The most text of each field one `POST speech/rundown` takes: a long reply, not a document. */
export const MAX_RUNDOWN_CHARS = 20000;

/** The recordings the server passes on to speech to text, by content type, with the file extension it names them by. */
export const SPEECH_AUDIO_TYPES: Readonly<Record<string, string>> = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
};
