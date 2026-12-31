/**
 * @mechanic ui-http-api
 * @responsibility Translate HTTP/JSON requests into engine-api calls and engine results into the wire contract.
 * @hides A thin router (a route table over Node `http`). Hides the URL scheme, JSON (de)serialisation, multipart rerun bodies, step-paths in URLs in their storage form via step-path-codec, mapping validation-error[] to 422 and unknown runs or nodes to 404, staging uploaded extra-context files inside the project root before calling rerun or planRerun (deleted once the engine has copied them), and the localhost guard: requests whose Host or Origin is not the server's own are refused, so no web page can start a paid run.
 * @interface handle(request, response, url) → whether it was an API route. Routes (all JSON, under `/api`): GET pipelines; POST validate {path}; GET repos/branches?path=<repo path> → repo-branches (one engine.listBranches call; the path as the New run form holds it, relative paths against the project root like a start-run repo path; a path that is not a git repository answers 422 with the binder's validation error on field `path`); POST runs {run request, `pauseAfter`?, `bases`?} → {runId}; GET runs?pipeline&limit; GET runs/:id → run view; GET runs/:id/pipeline; GET runs/:id/extra-context (each file copy read through shown-file: one over the limit answers `tooLarge` instead of its text); GET runs/:id/review?base= → the run's PRs under a review base (with the run's base offer); GET runs/:id/review/:pr?base= → one PR's review (`:pr` is the PR id, `<repo>` or `<repo>:<n>`, URL-encoded); `base` is `run` or `parent`, absent for the run's default: any other value answers 400, a base the run doesn't offer 422; each PR summary's viewer paths are for the base it was asked under; GET runs/:id/steps → the step review list (with viewed marks, comment and fix counts); GET runs/:id/steps/:path → the node's step provenance (`:path` in storage form, URL-encoded; 404 for a node step-review doesn't list); the step's output review under runs/:id/steps/:path/review: GET, POST comments {output, line, text}, PATCH comments/:cid {text}, DELETE comments/:cid, PUT overall {text}, PUT viewed {output, viewed} → the output review (400 when the review refuses it); a subject's Review Buddy under runs/:id/review/:pr/buddy or runs/:id/steps/:path/buddy (the subject key `~steps/<path>`), with the same routes for both: GET → buddy view, POST start, POST messages {text, context? {file?, symbol?, comment? (a dyffle or output comment id), finding?, output?, line?}, voice?} → 202, POST stop, POST finish (Finish review: declines pending cards, marks the review done), POST proposals/:pid {decision}, PATCH and DELETE fixes/:fid (a pipeline fix's `pipeline` {target?, step?, diff?} is checked again), POST fixes/:fid/save (Save to project file: a pipeline fix's change into the project's pipeline or context file) → {file}, GET fixes.md → {markdown, file?}; GET runs/:id/fixes → every started subject's fix list in one markdown {runId, markdown, file?, prs, steps}; GET runs/:id/nodes/:path/(output/:name (with its type and hash, through step-review) | transcript | logs/:stream | context), each read through shown-file: a file over the shown limit answers `tooLarge` with its size instead of its text; GET runs/:id/nodes/:path/raw/(output/:name | logs/:stream | transcript | context/:index | instructions) → the file streamed as text/plain (only a recorded node's files, found by what names them, never a path from the URL); POST runs/:id/rerun/preview and POST runs/:id/rerun (JSON, or multipart: request + files; `pauseAfter`? as written, checked by the engine) → preview | {runId}; POST runs/:id/cancel {force?} (a run this server follows, through its handle: force kills the current step at once, like a second Ctrl-C; otherwise a paused run, through engine.cancelRun); POST runs/:id/pause {cancel?} (the run pauses after its current step, wherever it runs; `cancel` withdraws the request) → {runId, pauseRequested}; POST runs/:id/resume (a paused run continues in place, followed live by this server) → {runId}. The rerun bodies carry no `bases`.
 * @dependsOn engine-api, shown-file, step-path-codec, live-run-registry, pr-review, review-buddy, step-review, step-output-review, review-subject, review-base, ui-api-contract, validation-error, run-request, rerun-preview-result
 * @rejected Letting the server read `runs/` files directly for what engine-api lacks: it would be a second reader of the run-store layout (r20).
 * @invariant Holds no state and makes no decisions: one engine call (or registry, review or buddy call) per route.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stepPathCodec } from '@limnos/engine';
import type { Engine, ExtraContextFile, LoadResult, PipelineFile, RepoBranches, RerunRequest, StepPath, ValidationError } from '@limnos/engine';
import { API_PREFIX, RERUN_FILES_FIELD, RERUN_REQUEST_FIELD, isReviewBase, subjectKey } from '../contract/ui-api-contract.js';
import type {
  ApiError,
  SavedFix,
  CancelResult,
  PauseAnswer,
  NodeContextEntry,
  NodeLog,
  NodeOutput,
  NodeTranscript,
  RawFile,
  PipelineEntry,
  PrSummary,
  PrViewerPaths,
  ReviewBase,
  RunPipeline,
  StartedRun,
} from '../contract/ui-api-contract.js';
import type { BuddyContext, FixPatch, OutputCommentBody } from '../contract/ui-api-contract.js';
import type { ReviewBuddy, SendResult } from './buddy/review-buddy.js';
import type { LiveRunRegistry } from './live-run-registry.js';
import { ReviewBaseUnavailable } from './review/review-service.js';
import type { ReviewService } from './review/review-service.js';
import { OutputReviewRefused } from './review/step-output-review.js';
import type { StepOutputReview } from './review/step-output-review.js';
import type { StepReview } from './review/step-review.js';
import type { RunViewReader } from './run-view-reader.js';
import type { NodeTexts, ShownText } from './shown-file.js';
import type { StagedUploads, Upload, UploadStager } from './upload-stager.js';

/** Largest request body accepted (uploads included). */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** What a route answers: JSON, or (`file`) a file streamed raw. */
interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly file?: string;
}

interface RouteRequest {
  readonly params: readonly string[];
  readonly url: URL;
  readonly request: IncomingMessage;
}

interface Route {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly pattern: RegExp;
  readonly handle: (route: RouteRequest) => Promise<Reply>;
}

/** A request the server can't use (bad JSON, a missing field); answered with 400 and its message. */
class BadRequest extends Error {}

const SEGMENT = '([^/]+)';

/** The JSON API over engine-api (Adapter): one engine or registry call per route. */
export class UiHttpApi {
  private readonly routes: readonly Route[];

  constructor(
    private readonly engine: Engine,
    private readonly registry: LiveRunRegistry,
    private readonly views: RunViewReader,
    private readonly uploads: UploadStager,
    private readonly reviews: ReviewService,
    private readonly buddy: ReviewBuddy,
    private readonly viewer: { paths(runId: string, pr: string, base: ReviewBase): PrViewerPaths },
    private readonly steps: StepReview,
    private readonly outputReviews: StepOutputReview,
    private readonly texts: NodeTexts,
  ) {
    const run = `^${API_PREFIX}/runs/${SEGMENT}`;
    const node = `${run}/nodes/${SEGMENT}`;
    const step = `${run}/steps/${SEGMENT}`;
    const stepReview = `${step}/review`;
    this.routes = [
      { method: 'GET', pattern: new RegExp(`^${API_PREFIX}/pipelines$`), handle: () => this.pipelines() },
      { method: 'POST', pattern: new RegExp(`^${API_PREFIX}/validate$`), handle: r => this.validate(r) },
      { method: 'GET', pattern: new RegExp(`^${API_PREFIX}/repos/branches$`), handle: r => this.branches(r) },
      { method: 'GET', pattern: new RegExp(`^${API_PREFIX}/runs$`), handle: r => this.listRuns(r) },
      { method: 'POST', pattern: new RegExp(`^${API_PREFIX}/runs$`), handle: r => this.startRun(r) },
      { method: 'GET', pattern: new RegExp(`${run}$`), handle: r => this.getRun(r) },
      { method: 'GET', pattern: new RegExp(`${run}/pipeline$`), handle: r => this.runPipeline(r) },
      { method: 'GET', pattern: new RegExp(`${run}/extra-context$`), handle: r => this.extraContext(r) },
      { method: 'POST', pattern: new RegExp(`${run}/cancel$`), handle: r => this.cancel(r) },
      { method: 'POST', pattern: new RegExp(`${run}/pause$`), handle: r => this.pause(r) },
      { method: 'POST', pattern: new RegExp(`${run}/resume$`), handle: r => this.resume(r) },
      { method: 'POST', pattern: new RegExp(`${run}/rerun/preview$`), handle: r => this.rerun(r, 'preview') },
      { method: 'POST', pattern: new RegExp(`${run}/rerun$`), handle: r => this.rerun(r, 'start') },
      { method: 'GET', pattern: new RegExp(`${run}/review$`), handle: r => this.review(r) },
      { method: 'GET', pattern: new RegExp(`${run}/review/${SEGMENT}$`), handle: r => this.prReview(r) },
      { method: 'GET', pattern: new RegExp(`${run}/fixes$`), handle: r => this.runFixes(r) },
      { method: 'GET', pattern: new RegExp(`${run}/steps$`), handle: r => this.stepList(r) },
      { method: 'GET', pattern: new RegExp(`${step}$`), handle: r => this.stepNode(r) },
      { method: 'GET', pattern: new RegExp(`${stepReview}$`), handle: r => this.stepReview(r) },
      { method: 'POST', pattern: new RegExp(`${stepReview}/comments$`), handle: r => this.stepAddComment(r) },
      { method: 'PATCH', pattern: new RegExp(`${stepReview}/comments/${SEGMENT}$`), handle: r => this.stepUpdateComment(r) },
      { method: 'DELETE', pattern: new RegExp(`${stepReview}/comments/${SEGMENT}$`), handle: r => this.stepRemoveComment(r) },
      { method: 'PUT', pattern: new RegExp(`${stepReview}/overall$`), handle: r => this.stepOverall(r) },
      { method: 'PUT', pattern: new RegExp(`${stepReview}/viewed$`), handle: r => this.stepViewed(r) },
      // A subject's Review Buddy: the same routes for a PR (`:pr` is its key) and a step (`:path`, mapped to `~steps/<path>`).
      ...this.buddyRoutes(`${run}/review/${SEGMENT}/buddy`, key => key),
      ...this.buddyRoutes(`${step}/buddy`, path => subjectKey({ kind: 'step', path })),
      { method: 'GET', pattern: new RegExp(`${node}/output/${SEGMENT}$`), handle: r => this.output(r) },
      { method: 'GET', pattern: new RegExp(`${node}/transcript$`), handle: r => this.transcript(r) },
      { method: 'GET', pattern: new RegExp(`${node}/logs/(stdout|stderr)$`), handle: r => this.logs(r) },
      { method: 'GET', pattern: new RegExp(`${node}/context$`), handle: r => this.context(r) },
      // A file a view shows, raw (for one too large to show): only files of a recorded node, by what names them.
      { method: 'GET', pattern: new RegExp(`${node}/raw/output/${SEGMENT}$`), handle: r => this.raw(r, ([name = '']) => ({ kind: 'output', name })) },
      { method: 'GET', pattern: new RegExp(`${node}/raw/logs/(stdout|stderr)$`), handle: r => this.raw(r, ([stream]) => ({ kind: 'log', stream: stream === 'stderr' ? 'stderr' : 'stdout' })) },
      { method: 'GET', pattern: new RegExp(`${node}/raw/transcript$`), handle: r => this.raw(r, () => ({ kind: 'transcript' })) },
      { method: 'GET', pattern: new RegExp(`${node}/raw/context/(\\d{1,6})$`), handle: r => this.raw(r, ([index = '']) => ({ kind: 'context', index: Number(index) })) },
      { method: 'GET', pattern: new RegExp(`${node}/raw/instructions$`), handle: r => this.raw(r, () => ({ kind: 'instructions' })) },
    ];
  }

  /** The buddy routes under `base`; `key` turns the subject's URL segment into its subject key. */
  private buddyRoutes(base: string, key: (segment: string) => string): Route[] {
    const subject = (route: RouteRequest): RouteRequest => {
      const [runId = '', segment = '', ...rest] = route.params;
      return { ...route, params: [runId, key(segment), ...rest] };
    };
    return [
      { method: 'GET', pattern: new RegExp(`${base}$`), handle: r => this.buddyView(subject(r)) },
      { method: 'POST', pattern: new RegExp(`${base}/start$`), handle: r => this.buddyStart(subject(r)) },
      { method: 'POST', pattern: new RegExp(`${base}/messages$`), handle: r => this.buddyMessage(subject(r)) },
      { method: 'POST', pattern: new RegExp(`${base}/stop$`), handle: r => this.buddyStop(subject(r)) },
      { method: 'POST', pattern: new RegExp(`${base}/finish$`), handle: r => this.buddyFinish(subject(r)) },
      { method: 'POST', pattern: new RegExp(`${base}/proposals/${SEGMENT}$`), handle: r => this.buddyDecide(subject(r)) },
      { method: 'GET', pattern: new RegExp(`${base}/fixes\\.md$`), handle: r => this.buddyFixesMarkdown(subject(r)) },
      { method: 'PATCH', pattern: new RegExp(`${base}/fixes/${SEGMENT}$`), handle: r => this.buddyUpdateFix(subject(r)) },
      { method: 'DELETE', pattern: new RegExp(`${base}/fixes/${SEGMENT}$`), handle: r => this.buddyRemoveFix(subject(r)) },
      { method: 'POST', pattern: new RegExp(`${base}/fixes/${SEGMENT}/save$`), handle: r => this.buddySaveFix(subject(r)) },
    ];
  }

  /** Answers an API request; false when `url` is not under the API prefix. */
  public async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) {
      return false;
    }
    let reply: Reply;
    const matching = this.routes.filter(route => route.pattern.test(url.pathname));
    const route = matching.find(candidate => candidate.method === request.method);
    if (route === undefined) {
      reply = matching.length > 0 ? message(405, `${request.method ?? '?'} is not allowed on ${url.pathname}`) : message(404, `no route ${url.pathname}`);
    } else {
      try {
        const params = (route.pattern.exec(url.pathname) ?? []).slice(1).map(decodeParam);
        reply = await route.handle({ params, url, request });
      } catch (error) {
        reply = error instanceof BadRequest ? message(400, error.message) : message(500, error instanceof Error ? error.message : String(error));
      }
    }
    if (reply.file !== undefined && await this.texts.files.stream(reply.file, response)) {
      return true;
    }
    sendJson(response, reply.file !== undefined ? 404 : reply.status, reply.file !== undefined ? { message: 'the file is gone' } satisfies ApiError : reply.body);
    return true;
  }

  // ---- pipelines ----------------------------------------------------------------------------

  private async pipelines(): Promise<Reply> {
    return ok((await this.engine.listPipelines()).map(entry));
  }

  private async validate({ request }: RouteRequest): Promise<Reply> {
    const body = await readJson(request);
    const path = stringField(body, 'path', true);
    const result = await this.engine.loadPipeline(path);
    return result.ok ? ok(entry({ path, ...result })) : invalid(result.errors);
  }

  // ---- repos --------------------------------------------------------------------------------

  private async branches({ url }: RouteRequest): Promise<Reply> {
    const path = url.searchParams.get('path');
    if (path === null || path.trim() === '') {
      throw new BadRequest('`path` is required');
    }
    const listed = await this.engine.listBranches(path);
    return listed.ok ? ok(listed.branches satisfies RepoBranches) : invalid(listed.errors);
  }

  // ---- runs ---------------------------------------------------------------------------------

  private async listRuns({ url }: RouteRequest): Promise<Reply> {
    const pipeline = url.searchParams.get('pipeline');
    const limitText = url.searchParams.get('limit');
    const limit = limitText === null ? undefined : Number(limitText);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new BadRequest('`limit` must be a positive whole number');
    }
    return ok(await this.engine.listRuns({ ...pipeline !== null ? { pipeline } : {}, ...limit !== undefined ? { limit } : {} }));
  }

  private async startRun({ request }: RouteRequest): Promise<Reply> {
    const body = await readJson(request);
    const to = stringField(body, 'to', false);
    const pauseAfter = stringField(body, 'pauseAfter', false);
    const inputs = recordField(body, 'inputs');
    const repos = recordField(body, 'repos');
    // Passed as written: the engine alone decides each base (r1).
    const bases = recordField(body, 'bases');
    const started = await this.engine.startRun({
      pipeline: stringField(body, 'pipeline', true),
      ...inputs !== undefined ? { inputs } : {},
      ...repos !== undefined ? { repos } : {},
      ...bases !== undefined ? { bases } : {},
      ...to !== undefined ? { to } : {},
      ...pauseAfter !== undefined ? { pauseAfter } : {},
    });
    if (!started.ok) {
      return invalid(started.errors);
    }
    this.registry.track(started.handle);
    return { status: 201, body: { runId: started.handle.runId } satisfies StartedRun };
  }

  private async getRun({ params }: RouteRequest): Promise<Reply> {
    const [runId = ''] = params;
    return found(await this.views.read(runId), `run ${runId}`);
  }

  private async runPipeline({ params }: RouteRequest): Promise<Reply> {
    const [runId = ''] = params;
    const loaded = await this.engine.getRunPipeline(runId);
    if (loaded === undefined) {
      return notFound(`run ${runId}`);
    }
    return ok((loaded.ok ? { valid: true, pipeline: loaded.pipeline } : { valid: false, errors: loaded.errors }) satisfies RunPipeline);
  }

  private async extraContext({ params }: RouteRequest): Promise<Reply> {
    const [runId = ''] = params;
    return found(await this.texts.extraContext(runId), `run ${runId}`);
  }

  private async cancel({ params, request }: RouteRequest): Promise<Reply> {
    const [runId = ''] = params;
    const force = (await readJson(request))['force'];
    if (force !== undefined && typeof force !== 'boolean') {
      throw new BadRequest('`force` must be true or false');
    }
    // A run this server follows is cancelled through its handle; a paused one, from anywhere, by the engine.
    if (!this.registry.cancel(runId, { force: force === true }) && !(await this.engine.cancelRun(runId)).ok) {
      return message(409, `run ${runId} was not started by this UI and isn't paused (or has ended): cancel it where it runs, with Ctrl-C`);
    }
    return { status: 202, body: { runId, cancelled: true, force: force === true } satisfies CancelResult };
  }

  private async pause({ params, request }: RouteRequest): Promise<Reply> {
    const [runId = ''] = params;
    const cancel = (await readJson(request))['cancel'];
    if (cancel !== undefined && typeof cancel !== 'boolean') {
      throw new BadRequest('`cancel` must be true or false');
    }
    const result = cancel === true ? await this.engine.cancelPause(runId) : await this.engine.pauseRun(runId);
    if (!result.ok) {
      return refused(result.errors);
    }
    return { status: 202, body: { runId, pauseRequested: cancel !== true } satisfies PauseAnswer };
  }

  /** Continues a paused run in place; this server then follows it live and may cancel it. */
  private async resume({ params }: RouteRequest): Promise<Reply> {
    const [runId = ''] = params;
    const resumed = await this.engine.resumeRun(runId);
    if (!resumed.ok) {
      return refused(resumed.errors);
    }
    this.registry.track(resumed.handle);
    return { status: 202, body: { runId: resumed.handle.runId } satisfies StartedRun };
  }

  private async rerun({ params, request }: RouteRequest, action: 'preview' | 'start'): Promise<Reply> {
    const [parent = ''] = params;
    const { body, uploads } = await readRerunBody(request);
    const from = stepPathCodec.parse(stringField(body, 'from', true));
    if (!from.ok) {
      return invalid(from.errors.map(error => ({ ...error, path: 'from' })));
    }
    if (body['mode'] === 'patch' && body['pipelineDir'] !== undefined) {
      // A pipeline fix means Reforge: a patch keeps the nodes' results, so a changed pipeline can't apply to them.
      return invalid([{ code: 'invalid-value', path: 'mode', message: 'a rerun with a suggested pipeline (`pipelineDir`) is a Reforge: `mode: patch` can\'t carry pipeline fixes' }]);
    }
    const staged: StagedUploads = await this.uploads.stage(uploads);
    try {
      const rerun = rerunRequest(parent, from.value, body, staged.files);
      if (action === 'preview') {
        const previewed = await this.engine.planRerun(rerun);
        return previewed.ok ? ok(previewed.preview) : invalid(previewed.errors);
      }
      const started = await this.engine.rerun(rerun);
      if (!started.ok) {
        return invalid(started.errors);
      }
      this.registry.track(started.handle);
      return { status: 201, body: { runId: started.handle.runId } satisfies StartedRun };
    } finally {
      // The engine has copied the files into the run (or the scratch preview) by now.
      await staged.dispose();
    }
  }

  // ---- review -------------------------------------------------------------------------------

  private async review({ params, url }: RouteRequest): Promise<Reply> {
    const [runId = ''] = params;
    const base = reviewBaseParam(url);
    return withReviewBase(async () => {
      const list = await this.reviews.list(runId, base);
      return found(list === undefined ? undefined : { ...list, prs: list.prs.map(pr => this.withViewer(runId, pr)) }, `run ${runId}`);
    });
  }

  private async prReview({ params, url }: RouteRequest): Promise<Reply> {
    const [runId = '', pr = ''] = params;
    const base = reviewBaseParam(url);
    return withReviewBase(async () => {
      const review = await this.reviews.review(runId, pr, base);
      return found(review === undefined ? undefined : { ...review, summary: this.withViewer(runId, review.summary) }, `PR ${pr} in run ${runId}`);
    });
  }

  /** A PR summary with the paths of dyffle's pages for it, under the base it was asked for. */
  private withViewer(runId: string, pr: PrSummary): PrSummary {
    return { ...pr, viewer: this.viewer.paths(runId, pr.id, pr.resolvedBase.asked) };
  }

  // ---- step review --------------------------------------------------------------------------

  private async stepList({ params }: RouteRequest): Promise<Reply> {
    const [runId = ''] = params;
    const list = await this.steps.list(runId);
    return found(list === undefined ? undefined : await this.outputReviews.annotate(list), `run ${runId}`);
  }

  private async stepNode({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', path = ''] = params;
    return found(await this.steps.node(runId, path), `step ${path} in run ${runId}`);
  }

  private async stepReview(route: RouteRequest): Promise<Reply> {
    return this.onStep(route, (runId, path) => this.outputReviews.read(runId, path));
  }

  private async stepAddComment(route: RouteRequest): Promise<Reply> {
    const body = await readJson(route.request);
    const line = body['line'];
    if (typeof line !== 'number' || !Number.isInteger(line)) {
      throw new BadRequest('`line` must be a whole number');
    }
    const text = body['text'];
    if (typeof text !== 'string') {
      throw new BadRequest('`text` must be a string');
    }
    const comment: OutputCommentBody = { output: stringField(body, 'output', true), line, text };
    return this.onStep(route, (runId, path) => this.outputReviews.addComment(runId, path, comment));
  }

  private async stepUpdateComment(route: RouteRequest): Promise<Reply> {
    const [, , id = ''] = route.params;
    const text = (await readJson(route.request))['text'];
    if (typeof text !== 'string') {
      throw new BadRequest('`text` must be a string');
    }
    return this.onStep(route, (runId, path) => this.outputReviews.updateComment(runId, path, id, text));
  }

  private async stepRemoveComment(route: RouteRequest): Promise<Reply> {
    const [, , id = ''] = route.params;
    return this.onStep(route, (runId, path) => this.outputReviews.removeComment(runId, path, id));
  }

  private async stepOverall(route: RouteRequest): Promise<Reply> {
    const text = (await readJson(route.request))['text'];
    if (typeof text !== 'string') {
      throw new BadRequest('`text` must be a string');
    }
    return this.onStep(route, (runId, path) => this.outputReviews.setOverall(runId, path, text));
  }

  private async stepViewed(route: RouteRequest): Promise<Reply> {
    const body = await readJson(route.request);
    const viewed = body['viewed'];
    if (typeof viewed !== 'boolean') {
      throw new BadRequest('`viewed` must be true or false');
    }
    const output = stringField(body, 'output', true);
    return this.onStep(route, (runId, path) => this.outputReviews.setViewed(runId, path, output, viewed));
  }

  /** A step's output review change: 404 for a node step-review doesn't know, 400 for what the review refuses. */
  private async onStep(route: RouteRequest, act: (runId: string, path: string) => Promise<unknown>): Promise<Reply> {
    const [runId = '', path = ''] = route.params;
    if (await this.steps.node(runId, path) === undefined) {
      return notFound(`step ${path} in run ${runId}`);
    }
    try {
      return ok(await act(runId, path));
    } catch (error) {
      if (error instanceof OutputReviewRefused) {
        return message(400, error.message);
      }
      throw error;
    }
  }

  // ---- review buddy -------------------------------------------------------------------------

  private async buddyView({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = ''] = params;
    return found(await this.buddy.view(runId, repo), `review subject ${repo} in run ${runId}`);
  }

  private async buddyFixesMarkdown({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = ''] = params;
    return found(await this.buddy.fixesMarkdown(runId, repo), `review subject ${repo} in run ${runId}`);
  }

  private async runFixes({ params }: RouteRequest): Promise<Reply> {
    const [runId = ''] = params;
    return found(await this.buddy.runFixes(runId), `run ${runId}`);
  }

  private async buddyStart({ params, request }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = ''] = params;
    const base = bodyReviewBase(await readJson(request));
    return withReviewBase(async () => found(await this.buddy.start(runId, repo, base), `review subject ${repo} in run ${runId}`));
  }

  private async buddyMessage({ params, request }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = ''] = params;
    const body = await readJson(request);
    const text = body['text'];
    if (typeof text !== 'string') {
      throw new BadRequest('`text` must be a string');
    }
    const base = bodyReviewBase(body);
    return withReviewBase(async () => {
      const sent = await this.buddy.send(runId, repo, text, buddyContext(body['context']), body['voice'] === true, base);
      return sent === undefined ? notFound(`review subject ${repo} in run ${runId}`) : sentReply(sent);
    });
  }

  private async buddyStop({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = ''] = params;
    return found(await this.buddy.stop(runId, repo), `review subject ${repo} in run ${runId}`);
  }

  private async buddyFinish({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = ''] = params;
    return changed(await this.buddy.finish(runId, repo), `review subject ${repo} in run ${runId}`, 409);
  }

  private async buddyDecide({ params, request }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = '', proposal = ''] = params;
    const decision = (await readJson(request))['decision'];
    if (decision !== 'log' && decision !== 'decline') {
      throw new BadRequest('`decision` must be `log` or `decline`');
    }
    return changed(await this.buddy.decide(runId, repo, proposal, decision), `review subject ${repo} in run ${runId}`, 409);
  }

  private async buddyUpdateFix({ params, request }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = '', fix = ''] = params;
    const patch = fixPatch(await readJson(request));
    return changed(await this.buddy.updateFix(runId, repo, fix, patch), `review subject ${repo} in run ${runId}`, 400);
  }

  private async buddyRemoveFix({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = '', fix = ''] = params;
    return changed(await this.buddy.removeFix(runId, repo, fix), `review subject ${repo} in run ${runId}`, 404);
  }

  private async buddySaveFix({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', repo = '', fix = ''] = params;
    const saved = await this.buddy.saveFixToProject(runId, repo, fix);
    if (saved === undefined) {
      return notFound(`review subject ${repo} in run ${runId}`);
    }
    return saved.kind === 'saved' ? ok({ file: saved.file } satisfies SavedFix) : message(409, saved.message);
  }

  // ---- nodes --------------------------------------------------------------------------------

  private async output({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', path = '', name = ''] = params;
    nodePath(path); // a malformed path is the request's fault (400)
    const output = await this.steps.output(runId, path, name);
    return output === undefined ? notFound(`output ${name} of ${path} in run ${runId}`) : ok({ name, ...output } satisfies NodeOutput);
  }

  private async transcript({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', path = ''] = params;
    const shown = await this.texts.transcript(runId, nodePath(path));
    if (shown.kind === 'missing') {
      return notFound(`node ${path} in run ${runId}`);
    }
    return ok((shown.kind === 'entries' ? shown.entries : { tooLarge: shown.tooLarge }) satisfies NodeTranscript);
  }

  private async logs({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', path = '', stream] = params;
    const which = stream === 'stderr' ? 'stderr' : 'stdout';
    const shown = await this.texts.log(runId, nodePath(path), which);
    return ok({ stream: which, text: shown.kind === 'text' ? shown.text : null, ...tooLargeOf(shown) } satisfies NodeLog);
  }

  private async context({ params }: RouteRequest): Promise<Reply> {
    const [runId = '', path = ''] = params;
    const files = await this.texts.context(runId, nodePath(path));
    return found(files?.map(file => ({ label: file.label, path: file.path, ...file.shown.kind === 'text' ? { text: file.shown.text } : {}, ...tooLargeOf(file.shown) }) satisfies NodeContextEntry), `node ${path} in run ${runId}`);
  }

  /** Streams one file a view shows: found through the node's recorded files (never a path from the URL), 404 when there is none. */
  private async raw({ params }: RouteRequest, name: (rest: readonly string[]) => RawFile): Promise<Reply> {
    const [runId = '', path = '', ...rest] = params;
    const step = nodePath(path);
    const file = name(rest);
    const disk = file.kind === 'instructions' ? await this.steps.instructionsFile(runId, path) : await this.texts.path(runId, step, file);
    return disk === undefined ? notFound(`that file of node ${path} in run ${runId}`) : { status: 200, body: undefined, file: disk };
  }
}

/**
 * The localhost guard: a request is the server's own only when its Host is the server's address
 * and its Origin (sent by browsers on cross-site and on every POST) is absent or the server's own.
 * That stops another web page from starting runs, and DNS rebinding from reaching the API.
 * When the server is opened to the LAN, the machine's own LAN names (IPs, hostname) join the set;
 * any other Host or Origin is still refused.
 * @mechanic ui-http-api
 */
export class LocalhostGuard {
  private hosts: ReadonlySet<string> = new Set();

  /**
   * The port the server listens on, and the extra host names (no port) it answers to on the LAN;
   * nothing is allowed before it is known.
   */
  public listenOn(port: number, lanNames: readonly string[] = []): void {
    this.hosts = new Set(['127.0.0.1', 'localhost', ...lanNames].map(name => `${name.toLowerCase()}:${port}`));
  }

  /** Whether a Host header names this server (the check the review viewer makes, which takes any Origin). */
  public knowsHost(host: string | undefined): boolean {
    return host !== undefined && this.hosts.has(host.toLowerCase());
  }

  public allows(request: IncomingMessage): boolean {
    if (!this.knowsHost(request.headers.host)) {
      return false;
    }
    const origin = request.headers.origin;
    if (origin === undefined) {
      return true;
    }
    try {
      const parsed = new URL(origin);
      return parsed.protocol === 'http:' && this.hosts.has(parsed.host.toLowerCase());
    } catch {
      return false;
    }
  }
}

// ---- wire mapping ---------------------------------------------------------------------------

function entry(file: PipelineFile): PipelineEntry {
  const result: LoadResult = file;
  if (!result.ok) {
    return { path: file.path, valid: false, inputs: [], steps: [], errors: result.errors };
  }
  const { pipeline } = result;
  return {
    path: file.path,
    valid: true,
    name: pipeline.name,
    ...pipeline.description !== undefined ? { description: pipeline.description } : {},
    inputs: Object.values(pipeline.inputs),
    steps: pipeline.steps.map(step => ({ id: step.id, kind: step.kind })),
    errors: [],
  };
}

/** The too-large state of a guarded read, spread into a reply. */
function tooLargeOf(shown: ShownText): { tooLarge?: NonNullable<NodeLog['tooLarge']> } {
  return shown.kind === 'tooLarge' ? { tooLarge: shown.tooLarge } : {};
}

/** A storage step-path from a URL (`build/02-auth-api/implement`) as the engine's step-path. */
function nodePath(path: string): StepPath {
  const parsed = stepPathCodec.parseStorage(path);
  if (!parsed.ok) {
    throw new BadRequest(parsed.errors.map(error => error.message).join('; '));
  }
  const { step, slice, subStep } = parsed.value;
  return { step, ...slice !== undefined ? { slice: { index: slice.index } } : {}, ...subStep !== undefined ? { subStep } : {} };
}

/** The engine's rerun request from a body shaped like the contract's `RerunBody` plus the staged uploads. */
function rerunRequest(parent: string, from: StepPath, body: Record<string, unknown>, uploaded: readonly ExtraContextFile[]): RerunRequest {
  const mode = stringField(body, 'mode', false);
  if (mode !== undefined && mode !== 'reforge' && mode !== 'patch') {
    throw new BadRequest('`mode` is `reforge` or `patch`');
  }
  const snapshot = body['snapshot'];
  if (snapshot !== undefined && typeof snapshot !== 'boolean') {
    throw new BadRequest('`snapshot` must be true or false');
  }
  const pipeline = stringField(body, 'pipeline', false);
  const pipelineDir = stringField(body, 'pipelineDir', false);
  const to = stringField(body, 'to', false);
  const pauseAfter = stringField(body, 'pauseAfter', false);
  const inputs = recordField(body, 'inputs');
  const texts = stringList(body, 'contextTexts');
  const files: ExtraContextFile[] = [...stringList(body, 'contextFiles'), ...uploaded];
  return {
    parent,
    from,
    ...mode !== undefined ? { mode } : {},
    ...snapshot !== undefined ? { snapshot } : {},
    ...pipeline !== undefined ? { pipeline } : {},
    ...pipelineDir !== undefined ? { pipelineDir } : {},
    ...to !== undefined ? { to } : {},
    ...pauseAfter !== undefined ? { pauseAfter } : {},
    ...inputs !== undefined ? { inputs } : {},
    ...texts.length > 0 || files.length > 0 ? { extraContext: { ...texts.length > 0 ? { texts } : {}, ...files.length > 0 ? { files } : {} } } : {},
  };
}

// ---- replies --------------------------------------------------------------------------------

function ok(body: unknown): Reply {
  return { status: 200, body };
}

function invalid(errors: readonly ValidationError[]): Reply {
  return { status: 422, body: { errors } satisfies ApiError };
}

/** A pause or resume the engine refused: an unknown run is 404, one in the wrong state 409, anything else 422. */
function refused(errors: readonly ValidationError[]): Reply {
  if (errors.some(error => error.code === 'unknown-run')) {
    return message(404, errors.map(error => error.message).join('; '));
  }
  if (errors.some(error => error.code === 'invalid-run-state')) {
    return message(409, errors.map(error => error.message).join('; '));
  }
  return invalid(errors);
}

function message(status: number, text: string): Reply {
  return { status, body: { message: text } satisfies ApiError };
}

function notFound(what: string): Reply {
  return message(404, `no ${what}`);
}

/** The `?base=` of a review route: absent for the run's default; anything but `run` or `parent` is a bad request. */
function reviewBaseParam(url: URL): ReviewBase | undefined {
  const base = url.searchParams.get('base');
  if (base === null) {
    return undefined;
  }
  if (!isReviewBase(base)) {
    throw new BadRequest('`base` is `run` or `parent`');
  }
  return base;
}

/** A buddy body's `base`: absent for the run's default (or the base last shown); anything but `run` or `parent` is a bad request. */
function bodyReviewBase(body: Record<string, unknown>): ReviewBase | undefined {
  const base = body['base'];
  if (base === undefined) {
    return undefined;
  }
  if (!isReviewBase(base)) {
    throw new BadRequest('`base` is `run` or `parent`');
  }
  return base;
}

/** A sent message's reply: 202 with the view, 409 while a turn runs. */
function sentReply(sent: SendResult): Reply {
  switch (sent.kind) {
    case 'accepted':
      return { status: 202, body: sent.view };
    case 'busy':
      return message(409, 'the buddy is still answering: wait for it, or stop it');
    case 'empty':
      throw new BadRequest('`text` is empty');
  }
}

/** Answers a base the run doesn't offer with 422. */
async function withReviewBase(answer: () => Promise<Reply>): Promise<Reply> {
  try {
    return await answer();
  } catch (error) {
    if (error instanceof ReviewBaseUnavailable) {
      return message(422, error.message);
    }
    throw error;
  }
}

function found(value: unknown, what: string): Reply {
  return value === undefined ? notFound(what) : ok(value);
}

/** A path segment; a malformed `%` escape is the request's fault (400), not the server's. */
function decodeParam(param: string): string {
  try {
    return decodeURIComponent(param);
  } catch {
    throw new BadRequest(`${param} in the path is not valid URL encoding`);
  }
}

/** A buddy change: the new view, `status` with the reason when it was refused, 404 for an unknown PR. */
function changed(result: { readonly kind: 'ok'; readonly view: unknown } | { readonly kind: 'rejected'; readonly message: string } | undefined, what: string, status: number): Reply {
  if (result === undefined) {
    return notFound(what);
  }
  return result.kind === 'ok' ? ok(result.view) : message(status, result.message);
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

// ---- bodies ---------------------------------------------------------------------------------

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new BadRequest(`the request body is larger than ${MAX_BODY_BYTES / 1024 / 1024} MB`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return parseObject((await readBody(request)).toString('utf8'));
}

function parseObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text === '' ? '{}' : text);
  } catch {
    throw new BadRequest('the request body is not valid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BadRequest('the request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/** A rerun body: JSON, or multipart with the JSON in `request` and uploads in `files`. */
async function readRerunBody(request: IncomingMessage): Promise<{ body: Record<string, unknown>; uploads: Upload[] }> {
  const type = request.headers['content-type'] ?? '';
  if (!type.startsWith('multipart/form-data')) {
    return { body: await readJson(request), uploads: [] };
  }
  const bytes = await readBody(request);
  let form: FormData;
  try {
    // The web Request in Node parses multipart bodies; no parser dependency needed.
    form = await new Request('http://localhost/', { method: 'POST', headers: { 'content-type': type }, body: bytes }).formData();
  } catch {
    throw new BadRequest('the multipart body could not be parsed');
  }
  const json = form.get(RERUN_REQUEST_FIELD);
  if (typeof json !== 'string') {
    throw new BadRequest(`a multipart rerun needs its JSON in the \`${RERUN_REQUEST_FIELD}\` field`);
  }
  const uploads: Upload[] = [];
  for (const file of form.getAll(RERUN_FILES_FIELD)) {
    if (typeof file !== 'string') {
      uploads.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
    }
  }
  return { body: parseObject(json), uploads };
}

function stringField(body: Record<string, unknown>, name: string, required: true): string;
function stringField(body: Record<string, unknown>, name: string, required: false): string | undefined;
function stringField(body: Record<string, unknown>, name: string, required: boolean): string | undefined {
  const value = body[name];
  if (value === undefined && !required) {
    return undefined;
  }
  if (typeof value !== 'string' || value === '') {
    throw new BadRequest(`\`${name}\` must be a non-empty string`);
  }
  return value;
}

function recordField(body: Record<string, unknown>, name: string): Record<string, string> | undefined {
  const value = body[name];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !Object.values(value).every(item => typeof item === 'string')) {
    throw new BadRequest(`\`${name}\` must be an object of strings`);
  }
  return value as Record<string, string>;
}

/** The selection sent with a buddy message: the known fields with the right types, nothing else. */
function buddyContext(value: unknown): BuddyContext | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequest('`context` must be an object');
  }
  const body = value as Record<string, unknown>;
  return {
    ...typeof body['file'] === 'string' ? { file: body['file'] } : {},
    ...typeof body['symbol'] === 'string' ? { symbol: body['symbol'] } : {},
    ...typeof body['comment'] === 'string' && body['comment'] !== '' ? { comment: body['comment'] } : {},
    ...typeof body['finding'] === 'string' ? { finding: body['finding'] } : {},
    ...typeof body['output'] === 'string' && body['output'] !== '' ? { output: body['output'] } : {},
    ...typeof body['line'] === 'number' && Number.isInteger(body['line']) && body['line'] >= 1 ? { line: body['line'] } : {},
  };
}

function fixPatch(body: Record<string, unknown>): FixPatch {
  const patch: Record<string, unknown> = {};
  for (const key of ['file', 'symbol', 'problem', 'fix'] as const) {
    const value = body[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'string' && !(value === null && (key === 'file' || key === 'symbol'))) {
      throw new BadRequest(`\`${key}\` must be a string${key === 'file' || key === 'symbol' ? ' or null' : ''}`);
    }
    patch[key] = value;
  }
  const line = body['line'];
  if (line !== undefined) {
    if (line !== null && typeof line !== 'number') {
      throw new BadRequest('`line` must be a number or null');
    }
    patch['line'] = line;
  }
  const priority = body['priority'];
  if (priority !== undefined) {
    if (priority !== 'must' && priority !== 'nice') {
      throw new BadRequest('`priority` must be `must` or `nice`');
    }
    patch['priority'] = priority;
  }
  const pipeline = body['pipeline'];
  if (pipeline !== undefined) {
    if (typeof pipeline !== 'object' || pipeline === null) {
      throw new BadRequest('`pipeline` must be an object {target?, step?, diff?}');
    }
    const change: Record<string, string> = {};
    for (const key of ['target', 'step', 'diff'] as const) {
      const value = (pipeline as Record<string, unknown>)[key];
      if (value !== undefined && typeof value !== 'string') {
        throw new BadRequest(`\`pipeline.${key}\` must be a string`);
      }
      if (value !== undefined) {
        change[key] = value;
      }
    }
    patch['pipeline'] = change;
  }
  return patch;
}

function stringList(body: Record<string, unknown>, name: string): string[] {
  const value = body[name];
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new BadRequest(`\`${name}\` must be a list of strings`);
  }
  return value;
}
