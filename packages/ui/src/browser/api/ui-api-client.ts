/**
 * @mechanic ui-api-client
 * @responsibility Be the browser's only way to reach the server.
 * @hides A browser module. Hides URLs, fetch, JSON, multipart for extra-context files, turning 422 bodies into validation errors keyed by field, EventSource with reconnect, and the offline state (server unreachable) as one signal the shell shows.
 * @interface One typed method per route (listRuns, getRun, readOutput, cancel, …) returning ui-api-contract shapes; streamRun(id, onFrame), streamRuns(onFrame) and streamBuddy(id, repo, onFrame) → unsubscribe; the `online` signal.
 * @dependsOn ui-api-contract
 * @rejected Screens calling fetch themselves: URLs and error handling get copied into every screen and drift from the server.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { RERUN_FILES_FIELD, RERUN_REQUEST_FIELD, routes } from '../../contract/ui-api-contract';
import type { ApiError, BuddyContext, BuddyFrame, BuddyView, CancelBody, CancelResult, ExtraContextItem, FixesMarkdown, FixPatch, LogStream, NodeContextEntry, NodeLog, NodeOutput, PipelineEntry, PrReview, RerunBody, RerunPreview, RunFixes, RunListFrame, RunPipeline, RunReview, RunStreamFrame, RunSummary, RunView, SpeechStatus, StartedRun, StartRunBody, TranscriptEntry, TranscriptionResult, ValidationError } from '../../contract/ui-api-contract';

/** A call the server answered with a non-2xx status, or that never reached it (`status` 0). */
export class ApiFailure extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly errors: readonly ValidationError[] = [],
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

  public getExtraContext(runId: string): Promise<ExtraContextItem[]> {
    return this.json('GET', routes.extraContext(runId));
  }

  public readOutput(runId: string, path: string, name: string): Promise<NodeOutput> {
    return this.json('GET', routes.output(runId, path, name));
  }

  public readTranscript(runId: string, path: string): Promise<TranscriptEntry[]> {
    return this.json('GET', routes.transcript(runId, path));
  }

  public readLog(runId: string, path: string, stream: LogStream): Promise<NodeLog> {
    return this.json('GET', routes.logs(runId, path, stream));
  }

  public readContext(runId: string, path: string): Promise<NodeContextEntry[]> {
    return this.json('GET', routes.context(runId, path));
  }

  /** Cancels a run this server started; `force` kills the current step at once. */
  /** The PRs of a run, one per repo; asking starts the dyffle checks in the background. */
  public getReview(runId: string): Promise<RunReview> {
    return this.json('GET', routes.review(runId));
  }

  public getPrReview(runId: string, repo: string): Promise<PrReview> {
    return this.json('GET', routes.prReview(runId, repo));
  }

  public getBuddy(runId: string, repo: string): Promise<BuddyView> {
    return this.json('GET', routes.buddy(runId, repo));
  }

  /** Greets with a summary of the PR, once; the server ignores it when the conversation has started. */
  public startBuddy(runId: string, repo: string): Promise<BuddyView> {
    return this.json('POST', routes.buddyStart(runId, repo));
  }

  /** Sends a message; the reply arrives on {@link streamBuddy}. */
  public sendBuddy(runId: string, repo: string, text: string, context?: BuddyContext, voice = false): Promise<BuddyView> {
    return this.json('POST', routes.buddyMessages(runId, repo), { text, ...context !== undefined ? { context } : {}, ...voice ? { voice: true } : {} });
  }

  public stopBuddy(runId: string, repo: string): Promise<BuddyView> {
    return this.json('POST', routes.buddyStop(runId, repo));
  }

  /** Finish review: declines pending cards and marks the review done, without the model. */
  public finishBuddy(runId: string, repo: string): Promise<BuddyView> {
    return this.json('POST', routes.buddyFinish(runId, repo));
  }

  /** Log fix or No change on a fix card. */
  public decideProposal(runId: string, repo: string, proposal: string, decision: 'log' | 'decline'): Promise<BuddyView> {
    return this.json('POST', routes.buddyProposal(runId, repo, proposal), { decision });
  }

  public updateFix(runId: string, repo: string, fix: string, patch: FixPatch): Promise<BuddyView> {
    return this.json('PATCH', routes.buddyFix(runId, repo, fix), patch);
  }

  public removeFix(runId: string, repo: string, fix: string): Promise<BuddyView> {
    return this.json('DELETE', routes.buddyFix(runId, repo, fix));
  }

  /** The fix list as the markdown a rerun gets as extra context, and the path of its `fixes.md`. */
  public getFixesMarkdown(runId: string, repo: string): Promise<FixesMarkdown> {
    return this.json('GET', routes.buddyFixesMd(runId, repo));
  }

  /** Every PR's fix list of a run, as one markdown: what Rerun with fixes gets. */
  public getRunFixes(runId: string): Promise<RunFixes> {
    return this.json('GET', routes.runFixes(runId));
  }

  /** Follows a PR's buddy: a snapshot, then every change; a reconnect starts with a fresh snapshot. */
  public streamBuddy(runId: string, repo: string, onFrame: (frame: BuddyFrame) => void): Unsubscribe {
    return this.stream(routes.buddyEvents(runId, repo), ['snapshot', 'entry', 'delta', 'status', 'fixes'], frame => {
      onFrame(frame as BuddyFrame);
      return false;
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

  public cancel(runId: string, options: CancelBody = {}): Promise<CancelResult> {
    return this.json('POST', routes.cancel(runId), options);
  }

  public listPipelines(): Promise<PipelineEntry[]> {
    return this.json('GET', routes.pipelines());
  }

  public validate(path: string): Promise<PipelineEntry> {
    return this.json('POST', routes.validate(), { path });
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
   * Follows a run: a snapshot, then its events. EventSource resumes with `Last-Event-ID` on a
   * dropped connection; when the server refused or went away, a new stream starts (with a fresh
   * snapshot) after a growing pause. The stream closes itself after `end`.
   */
  public streamRun(runId: string, onFrame: (frame: RunStreamFrame) => void): Unsubscribe {
    return this.stream(routes.runEvents(runId), ['snapshot', 'event', 'end'], frame => {
      onFrame(frame as RunStreamFrame);
      return (frame as RunStreamFrame).type === 'end';
    });
  }

  /** Follows the run list: the whole list first, then again whenever it changes. */
  public streamRuns(onFrame: (frame: RunListFrame) => void): Unsubscribe {
    return this.stream(routes.runListEvents(), ['runs'], frame => {
      onFrame(frame as RunListFrame);
      return false;
    });
  }

  /** Opens an SSE stream; `onFrame` answers true when the stream is done. */
  private stream(url: string, types: readonly string[], onFrame: (frame: unknown) => boolean): Unsubscribe {
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pause = RETRY_MIN_MS;
    let stopped = false;
    const stop = (): void => {
      stopped = true;
      source?.close();
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
    const open = (): void => {
      if (stopped) {
        return;
      }
      const current = new EventSource(url);
      source = current;
      current.addEventListener('open', () => {
        pause = RETRY_MIN_MS;
        this.onlineState.value = true;
      });
      current.addEventListener('error', () => {
        if (current.readyState === EventSource.CLOSED) {
          this.onlineState.value = false;
          timer = setTimeout(open, pause);
          pause = Math.min(pause * 2, RETRY_MAX_MS);
        } else if (current.readyState === EventSource.CONNECTING) {
          this.onlineState.value = false;
        }
      });
      for (const type of types) {
        current.addEventListener(type, message => {
          this.onlineState.value = true;
          const data = JSON.parse((message as MessageEvent<string>).data) as unknown;
          if (onFrame(data)) {
            stop();
          }
        });
      }
    };
    open();
    return stop;
  }

  private async json<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, files: readonly File[] = []): Promise<T> {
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
      throw new ApiFailure(response.status, error.message);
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
