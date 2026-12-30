/**
 * @mechanic ui-api-client
 * @responsibility Be the browser's only way to reach the server.
 * @hides A browser module. Hides URLs, fetch, JSON, multipart for extra-context files, turning 422 bodies into validation errors keyed by field, one multiplexed EventSource per tab for every stream (stream-mux.ts) with reconnect, and the offline state (server unreachable) as one signal the shell shows.
 * @interface One typed method per route (listRuns, getRun, readOutput, getSteps, getStepProvenance, getStepReview and its comment, overall and viewed writes, cancel, pause, resume, listBranches(path) → repo-branches, startRun with its `bases`, …) returning ui-api-contract shapes; streamRun(id, onFrame), streamRuns(onFrame), streamBuddy(id, subject key, onFrame) and streamViewer(id, pr, onEvent, mode?) → unsubscribe; getReview(id, mode?), and the review mode sent as `vs` with startBuddy and sendBuddy; the `online` signal.
 * @dependsOn ui-api-contract
 * @rejected Screens calling fetch themselves: URLs and error handling get copied into every screen and drift from the server.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { StreamMux } from './stream-mux';
import { RERUN_FILES_FIELD, RERUN_REQUEST_FIELD, routes } from '../../contract/ui-api-contract';
import type { ApiError, BuddyContext, BuddyFrame, BuddyView, CancelBody, CancelResult, FixesMarkdown, FixPatch, LogStream, NodeContextEntry, NodeLog, NodeOutput, NodeTranscript, OutputCommentBody, OutputCommentPatch, OutputOverallBody, OutputReview, OutputViewedBody, PauseAnswer, PipelineEntry, RawFile, RepoBranches, RerunBody, RerunPreview, ReviewMode, RunFixes, RunListFrame, RunPipeline, RunReview, RunStreamFrame, RunSummary, RunView, RundownBody, SavedFix, ShownExtraContextItem, SpeechStatus, StartedRun, StartRunBody, StepProvenance, StepReviewList, TranscriptionResult, ValidationError } from '../../contract/ui-api-contract';

/** The `vs` field of a buddy body: only parent mode is written. */
function modeBody(mode: ReviewMode | undefined): { readonly vs?: ReviewMode } {
  return mode === 'parent' ? { vs: mode } : {};
}

/** A call the server answered with a non-2xx status, or that never reached it (`status` 0). */
export class ApiFailure extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly errors: readonly ValidationError[] = [],
    /** The server's machine-readable reason, e.g. `no-parent`. */
    public readonly code?: string,
  ) {
    super(message);
  }

  /** The validation errors keyed by their YAML path (`inputs.scope`, `from`), for a form's fields. */
  public byField(): ReadonlyMap<string, readonly ValidationError[]> {
    const fields = new Map<string, ValidationError[]>();
    for (const error of this.errors) {
      const list = fields.get(error.path) ?? [];
      list.push(error);
      fields.set(error.path, list);
    }
    return fields;
  }

  /**
   * The validation errors put on a form's fields: each error goes to the longest field its path
   * starts with (`inputs.scope` → `inputs.scope`, `extraContext.files[0]` → `extraContext`); the
   * rest (and a non-422 failure's message) go to `general`.
   */
  public onFields(fields: readonly string[]): FieldErrors {
    const byField = new Map<string, ValidationError[]>();
    const general: string[] = this.errors.length === 0 ? [this.message] : [];
    for (const error of this.errors) {
      const field = fields
        .filter(f => error.path === f || error.path.startsWith(`${f}.`) || error.path.startsWith(`${f}[`))
        .sort((a, b) => b.length - a.length)[0];
      if (field === undefined) {
        general.push(error.path === '' ? error.message : `${error.path}: ${error.message}`);
      } else {
        byField.set(field, [...byField.get(field) ?? [], error]);
      }
    }
    return { byField, general };
  }
}

/** A form's validation errors: by field, and the ones no field holds. */
export interface FieldErrors {
  readonly byField: ReadonlyMap<string, readonly ValidationError[]>;
  readonly general: readonly string[];
}

export const NO_ERRORS: FieldErrors = { byField: new Map(), general: [] };

/** Unsubscribes from a stream. */
export type Unsubscribe = () => void;

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 15000;

/**
 * The server's HTTP API and event streams behind typed methods (a Gateway). It owns the one
 * `online` signal: false while the server can't be reached, true again on the next answer.
 */
export class UiApiClient {
  private readonly onlineState = signal(true);
  private readonly mux = new StreamMux(url => new EventSource(url), up => {
    this.onlineState.value = up;
  }, { retryMinMs: RETRY_MIN_MS, retryMaxMs: RETRY_MAX_MS });

  public get online(): ReadonlySignal<boolean> {
    return this.onlineState;
  }

  public listRuns(filter: { readonly pipeline?: string; readonly limit?: number } = {}): Promise<RunSummary[]> {
    const query = new URLSearchParams();
    if (filter.pipeline !== undefined) {
      query.set('pipeline', filter.pipeline);
    }
    if (filter.limit !== undefined) {
      query.set('limit', String(filter.limit));
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return this.json('GET', `${routes.runs()}${suffix}`);
  }

  public getRun(runId: string): Promise<RunView> {
    return this.json('GET', routes.run(runId));
  }

  public getRunPipeline(runId: string): Promise<RunPipeline> {
    return this.json('GET', routes.runPipeline(runId));
  }

  public getExtraContext(runId: string): Promise<ShownExtraContextItem[]> {
    return this.json('GET', routes.extraContext(runId));
  }

  public readOutput(runId: string, path: string, name: string): Promise<NodeOutput> {
    return this.json('GET', routes.output(runId, path, name));
  }

  /** The URL that streams one of a node's files as plain text, whatever its size (for Open raw, in a new tab). */
  public rawUrl(runId: string, path: string, file: RawFile): string {
    return routes.raw(runId, path, file);
  }

  public readTranscript(runId: string, path: string): Promise<NodeTranscript> {
    return this.json('GET', routes.transcript(runId, path));
  }

  public readLog(runId: string, path: string, stream: LogStream): Promise<NodeLog> {
    return this.json('GET', routes.logs(runId, path, stream));
  }

  public readContext(runId: string, path: string): Promise<NodeContextEntry[]> {
    return this.json('GET', routes.context(runId, path));
  }

  /** The PRs of a run, one per repo; asking starts the dyffle checks in the background. */
  public getReview(runId: string, mode?: ReviewMode): Promise<RunReview> {
    return this.json('GET', routes.review(runId, mode));
  }

  /** The run's Steps group: every listed node and its outputs, with viewed marks, comment and fix counts. */
  public getSteps(runId: string): Promise<StepReviewList> {
    return this.json('GET', routes.steps(runId));
  }

  /** How a node's outputs were made (`path` in storage form). */
  public getStepProvenance(runId: string, path: string): Promise<StepProvenance> {
    return this.json('GET', routes.step(runId, path));
  }

  /** The user's review of a step's outputs: line comments, overall comment, viewed marks. */
  public getStepReview(runId: string, path: string): Promise<OutputReview> {
    return this.json('GET', routes.stepReview(runId, path));
  }

  public addStepComment(runId: string, path: string, body: OutputCommentBody): Promise<OutputReview> {
    return this.json('POST', routes.stepComments(runId, path), body);
  }

  public updateStepComment(runId: string, path: string, comment: string, patch: OutputCommentPatch): Promise<OutputReview> {
    return this.json('PATCH', routes.stepComment(runId, path, comment), patch);
  }

  public removeStepComment(runId: string, path: string, comment: string): Promise<OutputReview> {
    return this.json('DELETE', routes.stepComment(runId, path, comment));
  }

  public setStepOverall(runId: string, path: string, body: OutputOverallBody): Promise<OutputReview> {
    return this.json('PUT', routes.stepOverall(runId, path), body);
  }

  /** Marks an output viewed (or not); the server stamps the mark with the output's current hash. */
  public setStepViewed(runId: string, path: string, body: OutputViewedBody): Promise<OutputReview> {
    return this.json('PUT', routes.stepViewed(runId, path), body);
  }

  public getBuddy(runId: string, subject: string): Promise<BuddyView> {
    return this.json('GET', routes.buddy(runId, subject));
  }

  /** Greets with a summary of the subject (a PR or a step), once; the server ignores it when the conversation has started. */
  public startBuddy(runId: string, subject: string, mode?: ReviewMode): Promise<BuddyView> {
    return this.json('POST', routes.buddyStart(runId, subject), mode === 'parent' ? modeBody(mode) : undefined);
  }

  /** Sends a message; the reply arrives on {@link streamBuddy}. */
  public sendBuddy(runId: string, subject: string, text: string, context?: BuddyContext, voice = false, mode?: ReviewMode): Promise<BuddyView> {
    return this.json('POST', routes.buddyMessages(runId, subject), { text, ...context !== undefined ? { context } : {}, ...voice ? { voice: true } : {}, ...modeBody(mode) });
  }

  public stopBuddy(runId: string, subject: string): Promise<BuddyView> {
    return this.json('POST', routes.buddyStop(runId, subject));
  }

  /** Finish review: declines pending cards and marks the review done, without the model. */
  public finishBuddy(runId: string, subject: string): Promise<BuddyView> {
    return this.json('POST', routes.buddyFinish(runId, subject));
  }

  /** Log fix or No change on a fix card. */
  public decideProposal(runId: string, subject: string, proposal: string, decision: 'log' | 'decline'): Promise<BuddyView> {
    return this.json('POST', routes.buddyProposal(runId, subject, proposal), { decision });
  }

  public updateFix(runId: string, subject: string, fix: string, patch: FixPatch): Promise<BuddyView> {
    return this.json('PATCH', routes.buddyFix(runId, subject, fix), patch);
  }

  public removeFix(runId: string, subject: string, fix: string): Promise<BuddyView> {
    return this.json('DELETE', routes.buddyFix(runId, subject, fix));
  }

  /** Save to project file: writes a pipeline fix's change into the project's pipeline or context file. */
  public saveFixToProject(runId: string, subject: string, fix: string): Promise<SavedFix> {
    return this.json('POST', routes.buddyFixSave(runId, subject, fix));
  }

  /** The fix list as the markdown a rerun gets as extra context, and the path of its `fixes.md`. */
  public getFixesMarkdown(runId: string, repo: string): Promise<FixesMarkdown> {
    return this.json('GET', routes.buddyFixesMd(runId, repo));
  }

  /** Every PR's fix list of a run, as one markdown: what Rerun with fixes gets. */
  public getRunFixes(runId: string): Promise<RunFixes> {
    return this.json('GET', routes.runFixes(runId));
  }

  /** Follows a review subject's buddy by its subject key: a snapshot, then every change; a reconnect starts with a fresh snapshot. */
  public streamBuddy(runId: string, subject: string, onFrame: (frame: BuddyFrame) => void): Unsubscribe {
    return this.mux.subscribe({
      topic: () => ({ kind: 'buddy', runId, pr: subject }),
      onFrame: (_event, data) => {
        onFrame(data as BuddyFrame);
        return false;
      },
    });
  }

  /**
   * Follows what changes for a PR's dyffle page (its live events: `status`, `views`, `review`),
   * for the frame that shows it; `open` again after the stream dropped and came back.
   */
  public streamViewer(runId: string, pr: string, onEvent: (event: string, data: unknown) => void, mode?: ReviewMode): Unsubscribe {
    return this.mux.subscribe({
      topic: () => ({ kind: 'viewer', runId, pr, ...mode === 'parent' ? { mode } : {} }),
      onFrame: (event, data) => {
        onEvent(event, data);
        return false;
      },
      onReconnect: () => onEvent('open', null),
    });
  }

  /** What voice the server offers: speech to text and reading aloud, each when configured and up. */
  public speechStatus(): Promise<SpeechStatus> {
    return this.json('GET', routes.speech());
  }

  /** What a recording says ('' for nothing heard). */
  public async transcribe(audio: Blob): Promise<TranscriptionResult> {
    const response = await this.send(routes.speechTranscribe(), { method: 'POST', headers: { 'content-type': audio.type, accept: 'application/json' }, body: audio });
    return await response.json() as TranscriptionResult;
  }

  /** `text` read aloud, as audio; `signal` drops the request (Stop). */
  public async speak(text: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.send(routes.speechSpeak(), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), ...signal !== undefined ? { signal } : {},
    });
    return await response.blob();
  }

  /** A finished reply's spoken rundown, chunk by chunk as the server streams it; `signal` drops it (Stop). Throws an ApiFailure, or when the stream is cut. */
  public async *rundown(body: RundownBody, signal: AbortSignal): AsyncIterable<string> {
    const response = await this.send(routes.speechRundown(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    const reader = response.body?.getReader();
    if (reader === undefined) {
      return;
    }
    const decoder = new TextDecoder();
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        const text = decoder.decode(value, { stream: true });
        if (text !== '') {
          yield text;
        }
      }
      const tail = decoder.decode();
      if (tail !== '') {
        yield tail;
      }
    } finally {
      if (!finished) {
        void reader.cancel().catch(() => undefined);
      }
    }
  }

  public cancel(runId: string, options: CancelBody = {}): Promise<CancelResult> {
    return this.json('POST', routes.cancel(runId), options);
  }

  /** Asks a running run to pause after its current step; `cancel` withdraws the request. */
  public pause(runId: string, options: { cancel?: boolean } = {}): Promise<PauseAnswer> {
    return this.json('POST', routes.pause(runId), options);
  }

  /** Continues a paused run in place. */
  public resume(runId: string): Promise<StartedRun> {
    return this.json('POST', routes.resume(runId), {});
  }

  public listPipelines(): Promise<PipelineEntry[]> {
    return this.json('GET', routes.pipelines());
  }

  public validate(path: string): Promise<PipelineEntry> {
    return this.json('POST', routes.validate(), { path });
  }

  /** The branches the repo at `path` offers as a base; a path that isn't a repo rejects with its validation error. */
  public listBranches(path: string): Promise<RepoBranches> {
    return this.json('GET', routes.branches(path));
  }

  public startRun(body: StartRunBody): Promise<StartedRun> {
    return this.json('POST', routes.runs(), body);
  }

  public planRerun(runId: string, body: RerunBody, files: readonly File[] = []): Promise<RerunPreview> {
    return this.json('POST', routes.rerunPreview(runId), body, files);
  }

  public rerun(runId: string, body: RerunBody, files: readonly File[] = []): Promise<StartedRun> {
    return this.json('POST', routes.rerun(runId), body, files);
  }

  /**
   * Follows a run: a snapshot, then its events. A reconnect resumes after the last event it got
   * (no snapshot); a run the server doesn't follow live sends fresh snapshots. Done after `end`.
   */
  public streamRun(runId: string, onFrame: (frame: RunStreamFrame) => void): Unsubscribe {
    let after: number | undefined;
    return this.mux.subscribe({
      topic: () => ({ kind: 'run', runId, ...after !== undefined ? { after } : {} }),
      onFrame: (_event, data) => {
        const frame = data as RunStreamFrame;
        if (frame.type === 'snapshot') {
          after = frame.seq;
        } else if (frame.type === 'event') {
          after = frame.event.seq;
        }
        onFrame(frame);
        return frame.type === 'end';
      },
    });
  }

  /** Follows the run list: the whole list first, then again whenever it changes. */
  public streamRuns(onFrame: (frame: RunListFrame) => void): Unsubscribe {
    return this.mux.subscribe({
      topic: () => ({ kind: 'runs' }),
      onFrame: (_event, data) => {
        onFrame(data as RunListFrame);
        return false;
      },
    });
  }

  private async json<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown, files: readonly File[] = []): Promise<T> {
    const init: RequestInit = { method, headers: { accept: 'application/json' } };
    if (files.length > 0) {
      const form = new FormData();
      form.set(RERUN_REQUEST_FIELD, JSON.stringify(body ?? {}));
      for (const file of files) {
        form.append(RERUN_FILES_FIELD, file, file.name);
      }
      init.body = form;
    } else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { ...init.headers, 'content-type': 'application/json' };
    }
    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      this.onlineState.value = false;
      throw new ApiFailure(0, `the Limnos server can't be reached (${String(error)})`);
    }
    this.onlineState.value = true;
    const text = await response.text();
    const parsed = text === '' ? undefined : JSON.parse(text) as unknown;
    if (!response.ok) {
      const error = (parsed ?? { message: response.statusText }) as ApiError;
      if ('errors' in error) {
        throw new ApiFailure(response.status, error.errors.map(e => e.message).join('; '), error.errors);
      }
      throw new ApiFailure(response.status, error.message, [], error.code);
    }
    return parsed as T;
  }

  /** A request whose answer isn't JSON when it works; a failure throws an {@link ApiFailure} with the server's message. */
  private async send(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      if (init.signal?.aborted !== true) {
        this.onlineState.value = false;
      }
      throw new ApiFailure(0, `the Limnos server can't be reached (${String(error)})`);
    }
    this.onlineState.value = true;
    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: response.statusText })) as { message?: string };
      throw new ApiFailure(response.status, error.message ?? response.statusText);
    }
    return response;
  }
}

/** The app's one client. */
export const api = new UiApiClient();
