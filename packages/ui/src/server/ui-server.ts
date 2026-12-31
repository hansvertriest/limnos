/**
 * @mechanic ui-server
 * @responsibility Start and stop the local UI: build one engine, serve the browser bundle and mount the API and event stream on one localhost port.
 * @hides A composition root (Node `http`, no framework). Hides sweeping what an earlier server left (dyffle trees of dead servers, old temp checkouts, runs its killed process left `running`, through the engine's recoverOrphanedRuns) at start, building the engine from the config the CLI hands over, binding to 127.0.0.1 by default or to the opt-in `host` (e.g. 0.0.0.0 for the LAN, which also lets the guard accept the machine's LAN IPv4 addresses, hostname and `<hostname>.local`), port choice and fallback to the next free port, opening the browser, serving the prebuilt static bundle with no CDN (with the web app manifest, the icons and the offline shell's `sw.js` at the root, so the app installs), then the extra static folders it is handed, in order and at the root, before the `index.html` fallback (the app's own files win a name clash, nothing outside a folder is reachable; it knows no package that hands it one), the localhost guard in front of every request (speech routes included) except dyffle's pages, which the review viewer guards with its token and the Host check, building the speech adapters from the speech settings it is given, and shutdown: close() cancels the runs this server owns through live-run-registry, waits for them to end, stops the Review Buddy's turns (its checkouts under `.limnos/review-checkouts` stay, for resume), stops the dyffle worker and removes this server's dyffle trees, then closes the streams and the server.
 * @interface startUiServer({ config, host?, port?, open?, staticDir?, extraStaticDirs?, pollMs?, heartbeatMs?, speech? }) → { url, port, lanUrls?, close() }. Called by the CLI's `ui` command.
 * @dependsOn engine-api, ui-http-api, shown-file, run-event-stream, live-run-registry, pr-review, pr-base-selector, review-viewer, review-comments, review-buddy, step-review, step-output-review, buddy-pipeline-context, suggested-pipeline, buddy-agent, buddy-log-store, buddy-event-stream, event-mux, speech-adapters, speech-http-api, speech-settings, spoken-rundown
 * @rejected A dev server (Vite) or Express in production: a second toolchain and dependency tree for a single-user localhost tool that serves one bundle and a dozen routes.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine } from '@limnos/engine';
import type { EngineConfig } from '@limnos/engine';
import { subjectKey } from '../contract/ui-api-contract.js';
import { SdkBuddyAgent } from './buddy/buddy-agent.js';
import type { BuddyAgent } from './buddy/buddy-agent.js';
import { BuddyEventStream } from './buddy-event-stream.js';
import { FileBuddyLogStore, REVIEWS_DIR } from './buddy/buddy-log-store.js';
import { HeadCheckouts, REVIEW_CHECKOUTS_DIR } from './buddy/code-checkouts.js';
import { ReviewBuddy } from './buddy/review-buddy.js';
import { RunPipelines } from './buddy/run-pipeline.js';
import { SuggestedPipelines } from './buddy/suggested-pipeline.js';
import { LiveRunRegistry } from './live-run-registry.js';
import { EventMux } from './event-mux.js';
import { RunEventStream } from './run-event-stream.js';
import { RunViewReader } from './run-view-reader.js';
import { AnalysisJobs } from './review/analysis-jobs.js';
import { sweepTrees } from './review/dyffle-analysis.js';
import { defaultChangeAnalyzer } from './review/change-analyzer.js';
import type { ChangeAnalyzer } from './review/change-analyzer.js';
import { REVIEW_CACHE_DIR, REVIEW_TREES_DIR, ReviewCache } from './review/review-cache.js';
import { GitRepo } from './review/git-repo.js';
import { PrBaseSelector } from './review/pr-base-selector.js';
import { ReviewService } from './review/review-service.js';
import { StepOutputReview } from './review/step-output-review.js';
import { StepReview } from './review/step-review.js';
import { NodeTexts } from './shown-file.js';
import { ReviewComments } from './review-viewer/review-comments.js';
import { ReviewViewer } from './review-viewer/review-viewer.js';
import { OpenAiTtsSynthesizer } from './speech/openai-tts-synthesizer.js';
import { SpeechHttpApi } from './speech/speech-http-api.js';
import type { SpeechSettings, Synthesizer, Transcriber } from './speech/speech-services.js';
import { SdkSpokenRundown } from './speech/spoken-rundown.js';
import type { SpokenRundown } from './speech/spoken-rundown.js';
import { WhisperTranscriber } from './speech/whisper-transcriber.js';
import { LocalhostGuard, sendJson, UiHttpApi } from './ui-http-api.js';
import { StaticFiles } from './static-files.js';
import { UploadStager } from './upload-stager.js';

/** The UI's default port; taken ports fall back to the next ones. */
export const DEFAULT_PORT = 4317;
const PORT_ATTEMPTS = 10;
/** The default bind address: this machine only. */
export const DEFAULT_HOST = '127.0.0.1';

export interface UiServerOptions {
  /** The engine config, exactly as the CLI builds it (runs folder and project root). */
  readonly config: EngineConfig;
  /** The address to bind; defaults to {@link DEFAULT_HOST}. A non-loopback one (0.0.0.0, a LAN IP) opens the UI to the LAN. */
  readonly host?: string;
  /** 0 picks any free port; a taken port falls back to the next ones. Defaults to {@link DEFAULT_PORT}. */
  readonly port?: number;
  /** Open the UI in the default browser once it listens. */
  readonly open?: boolean;
  /** The browser bundle folder; defaults to the package's `static/`. */
  readonly staticDir?: string;
  /**
   * More folders served at the root after the bundle's own files and before the `index.html`
   * fallback, in order, behind the same guard: another client's page (the notch's `notch.html`).
   */
  readonly extraStaticDirs?: readonly string[];
  readonly pollMs?: number;
  readonly heartbeatMs?: number;
  /** How PR reviews run dyffle; defaults to a worker thread (inline when running from source). */
  readonly reviewAnalyzer?: ChangeAnalyzer;
  /** The Review Buddy's agent; defaults to the Claude Agent SDK. */
  readonly buddyAgent?: BuddyAgent;
  /** The speech services for the buddy's voice; without them the mic is hidden and replies are text only. */
  readonly speech?: SpeechSettings;
  /** Stand-ins for the services `speech` names, for tests. */
  readonly transcriber?: Transcriber;
  readonly synthesizer?: Synthesizer;
  /** A stand-in for the spoken rundown's model, for tests. */
  readonly rundown?: SpokenRundown;
}

export interface UiServer {
  readonly url: string;
  readonly port: number;
  /** Present only when bound beyond loopback: the URLs other devices on the LAN can open. */
  readonly lanUrls?: readonly string[];
  /** Cancels the runs this server started and waits for them, then closes the streams and the server. */
  close(): Promise<void>;
}

export async function startUiServer(options: UiServerOptions): Promise<UiServer> {
  const engine = createEngine(options.config);
  const registry = new LiveRunRegistry();
  const views = new RunViewReader(engine, registry);
  const cache = new ReviewCache(join(options.config.projectRoot, REVIEW_CACHE_DIR));
  // What an earlier server left behind: dyffle trees of a killed server, the old temp checkouts.
  const trees = join(options.config.projectRoot, REVIEW_TREES_DIR);
  sweepTrees(trees);
  await HeadCheckouts.sweepTemp();
  // Runs a killed process left `running` would never end on their stream: end them as cancelled.
  // A run a live `limnos run` executes is left alone (the engine checks its owner's pid).
  await engine.recoverOrphanedRuns().catch(() => []);
  const jobs = new AnalysisJobs(options.reviewAnalyzer ?? defaultChangeAnalyzer(), cache, Date.now, trees);
  const reviews = new ReviewService(engine, jobs, dir => new GitRepo(dir), new PrBaseSelector(engine));
  const comments = new ReviewComments(join(options.config.projectRoot, REVIEWS_DIR));
  const runPipelines = new RunPipelines(engine);
  const logs = new FileBuddyLogStore(join(options.config.projectRoot, REVIEWS_DIR));
  // A run's PRs with the nodes that made them, so a step's provenance names the PRs its readers changed.
  // Always against the run base: provenance is who made what, not what differs from the parent.
  const prSteps = async (runId: string) => (await reviews.list(runId, 'run'))?.prs.map(pr => ({ id: pr.id, steps: pr.steps })) ?? [];
  // Every file a view shows goes through the shown-file guard: one over the limit is never read.
  const nodeTexts = new NodeTexts(engine);
  const stepReview = new StepReview(engine, runPipelines, { prSteps }, nodeTexts);
  const outputReview = new StepOutputReview(logs, stepReview, engine);
  const buddy = new ReviewBuddy(
    {
      review: (runId, pr, base) => reviews.review(runId, pr, base),
      pr: async (runId, id, base) => {
        const pr = await reviews.pr(runId, id, base);
        return pr === undefined ? undefined : { id: pr.id, key: pr.key, repo: pr.binding.name, repoDir: pr.binding.path, baseSha: pr.baseSha, title: await reviews.title(pr) };
      },
      prs: async runId => (await reviews.prs(runId))?.map(pr => pr.id),
      comments: (runId, key, baseSha) => ({ text: comments.promptText(runId, key, baseSha), count: comments.comments(runId, key).comments.length }),
      pipelines: runPipelines,
      pipelineFixes: new SuggestedPipelines(engine, options.config.projectRoot),
    },
    options.buddyAgent ?? new SdkBuddyAgent(),
    logs,
    new HeadCheckouts(join(options.config.projectRoot, REVIEW_CHECKOUTS_DIR)),
    undefined,
    {
      steps: stepReview,
      reviews: outputReview,
      // A step's buddy may read the run's repos as the run left them: their worktrees.
      repos: async runId => Object.values((await engine.getRun(runId))?.run.repos ?? {}).map(repo => repo.worktree),
    },
  );
  const heartbeatMs = options.heartbeatMs ?? 15000;
  const guard = new LocalhostGuard();
  // Comments saved in dyffle's page reach the PR's buddy: its count at once, the text with the next turn.
  const stopComments = comments.subscribe(saved => void buddy.commentsChanged(saved.runId, saved.pr));
  // A step's output review changed (a comment, the overall comment, a viewed mark): its buddy streams it, so another tab sees it.
  const stopOutputReview = outputReview.subscribe(changed => void buddy.commentsChanged(changed.runId, subjectKey({ kind: 'step', path: changed.path })));
  const viewer = new ReviewViewer(reviews, comments, host => guard.knowsHost(host), { heartbeatMs, ...options.pollMs !== undefined ? { pollMs: options.pollMs } : {} });
  const api = new UiHttpApi(engine, registry, views, new UploadStager(options.config.projectRoot), reviews, buddy, viewer, stepReview, outputReview, nodeTexts);
  const streams = new RunEventStream(engine, registry, views, { pollMs: options.pollMs ?? 2000, heartbeatMs });
  const buddyStreams = new BuddyEventStream(buddy, heartbeatMs);
  const mux = new EventMux(streams, buddyStreams, viewer, heartbeatMs);
  const speech = new SpeechHttpApi(options.transcriber ?? transcriberFor(options.speech), options.synthesizer ?? synthesizerFor(options.speech), options.rundown ?? rundownFor(options.speech));
  const files = new StaticFiles(options.staticDir ?? fileURLToPath(new URL('../../static', import.meta.url)), options.extraStaticDirs ?? []);

  const host = options.host ?? DEFAULT_HOST;
  const lan = !isLoopback(host);
  const server = createServer((request, response) => {
    void dispatch(request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        sendJson(response, 500, { message: error instanceof Error ? error.message : String(error) });
      } else {
        response.end();
      }
    });
  });
  const dispatch = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://limnos.invalid');
    // dyffle's pages run in a sandbox with no origin, which the guard refuses: the viewer checks the Host and its token itself.
    if (await viewer.handle(request, response, url)) {
      return;
    }
    if (!guard.allows(request)) {
      sendJson(response, 403, { message: 'requests must come from the Limnos UI itself' });
      return;
    }
    if (await mux.handle(request, response, url) || await streams.handle(request, response, url) || await buddyStreams.handle(request, response, url) || await speech.handle(request, response, url) || await api.handle(request, response, url)) {
      return;
    }
    await files.serve(url.pathname, response);
  };

  const port = await listen(server, host, options.port ?? DEFAULT_PORT);
  const names = lan ? lanNames(host) : [];
  // A wildcard bind is reachable on loopback too; any other address only on itself.
  const urlName = isWildcard(host) ? DEFAULT_HOST : urlHost(host);
  guard.listenOn(port, [...names, urlName]);
  const url = `http://${urlName}:${port}/`;
  if (options.open === true) {
    openBrowser(url);
  }
  let closing: Promise<void> | undefined;
  return {
    url,
    port,
    ...lan ? { lanUrls: names.map(name => `http://${name}:${port}/`) } : {},
    close: () => {
      closing ??= (async () => {
        await registry.cancelAll();
        stopComments();
        stopOutputReview();
        await buddy.close();
        await jobs.close();
        mux.closeAll();
        streams.closeAll();
        buddyStreams.closeAll();
        viewer.closeAll();
        await new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      })();
      return closing;
    },
  };
}

function transcriberFor(settings: SpeechSettings | undefined): Transcriber | undefined {
  return settings?.whisperUrl !== undefined ? new WhisperTranscriber({ url: settings.whisperUrl, ...settings.language !== undefined ? { language: settings.language } : {} }) : undefined;
}

function synthesizerFor(settings: SpeechSettings | undefined): Synthesizer | undefined {
  return settings?.ttsUrl !== undefined
    ? new OpenAiTtsSynthesizer({ url: settings.ttsUrl, ...settings.ttsModel !== undefined ? { model: settings.ttsModel } : {}, ...settings.ttsVoice !== undefined ? { voice: settings.ttsVoice } : {} })
    : undefined;
}

/** The spoken rundown: on unless the settings turn it off; it only runs when a voice asks (with TTS up). */
function rundownFor(settings: SpeechSettings | undefined): SpokenRundown | undefined {
  return settings?.rundown === false ? undefined : new SdkSpokenRundown({ ...settings?.rundownModel !== undefined ? { model: settings.rundownModel } : {} });
}

/** Listens on `host`, trying the next ports when one is taken; resolves to the port it got. */
async function listen(server: Server, host: string, first: number): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const port = first === 0 ? 0 : first + attempt;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const address = server.address();
      return typeof address === 'object' && address !== null ? address.port : port;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || first === 0 || attempt + 1 >= PORT_ATTEMPTS) {
        throw error;
      }
    }
  }
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

function isWildcard(host: string): boolean {
  return host === '0.0.0.0' || host === '::';
}

/** An address as it appears in a URL or Host header: IPv6 in brackets. */
function urlHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

/**
 * The names a LAN client may use to reach this machine: the bound address itself (unless a
 * wildcard), every non-internal IPv4 address, the hostname and `<hostname>.local`.
 */
function lanNames(host: string): string[] {
  const names = new Set<string>();
  if (!isWildcard(host)) {
    names.add(urlHost(host));
  }
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        names.add(address.address);
      }
    }
  }
  const name = hostname().toLowerCase();
  if (name !== '') {
    names.add(name);
    names.add(name.endsWith('.local') ? name : `${name}.local`);
  }
  return [...names];
}

function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // No browser to open: the URL is printed anyway.
  }
}
