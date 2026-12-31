/**
 * @mechanic review-viewer
 * @responsibility Serve dyffle's own pages for one PR (the diff view and the classic map) in a sandboxed frame, with what they read of a live dyffle server: the PR's index, its files' text, its review and a stream of changes.
 * @hides The `/review-viewer/<token>/<run-id>/<pr-id>/<base>/` folder (the review base a path segment, because dyffle's page reads its endpoints by relative URL; a path without one redirects to the run's default base, a base that isn't `run` or `parent` or that the run doesn't offer is not found) (outside `/api`, because the sandboxed page has no origin and the API's guard refuses that): the secret token in the path and the Host check against DNS rebinding, the page's sandbox CSP whose `connect-src` is that folder only, reading the pages from the installed dyffle without their web fonts, dyffle's live-server endpoints (`indexes.json`, `index.json`, `views.json`, `source.json`, `review.json`, `events`) for a PR under one base as one dyffle under the key `live` (its comments stored under the PR's stable key, the same set for every base), CORS for the page's opaque origin, gzip for the index, and following the PR (a new head or the checks becoming ready) by polling, so an open page reloads itself.
 * @interface handle(request, response, url) → whether it was a viewer route; paths(run, pr, base) → the diff view's and the classic map's paths under that review base, for the browser to frame; follow(run, pr, base?, sink) → whether the PR exists under that base (the run's default when absent), its live events to the sink until it closes; closeAll().
 * @dependsOn pr-review, review-comments, review-base, ui-api-contract
 * @rejected dyffle's LiveSession (`dyffle watch`) per PR: it watches a working tree and rebuilds on every save; a PR is two fixed commits, which the review service already indexes and caches. A page of limnos's own that re-implements the diff view: dyffle's page is the review UI, and gets dyffle's updates for free.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { ReviewBase } from '../../contract/ui-api-contract.js';
import { isReviewBase } from '../../contract/ui-api-contract.js';
import { ReviewBaseUnavailable } from '../review/review-service.js';
import type { ReviewService, ViewerIndex } from '../review/review-service.js';
import { PR_REVIEW_KEY } from './review-comments.js';
import type { ReviewComments } from './review-comments.js';

/** One PR of a run under one review base: what a viewer folder shows. */
interface ViewerTarget {
  readonly runId: string;
  readonly pr: string;
  readonly base: ReviewBase;
}

/** Where the viewer lives on the server. */
export const VIEWER_PREFIX = '/review-viewer';

/** dyffle's pages: `classic` is the folder map at the folder itself, `diff` the "Files changed" view next to it. */
export type ViewerPage = 'classic' | 'diff';

/** The most a page saves at once, as `dyffle serve` has it. */
const MAX_REVIEW_BYTES = 1 << 20;
/** JSON bodies larger than this are gzipped when the browser accepts it. */
const GZIP_FROM_BYTES = 16 * 1024;
const FONT_LINKS = /<link\b[^>]*fonts\.g[^>]*>\s*/g;
/** Where the classic map, served as dyffle watch, opens on its Changes list. */
const CHANGES_LIST_START = "useIndex(data, w ? { type: 'changes' } : undefined)";
const HIDE_CHANGES_BUTTON = '<style>#changesBtn{display:none!important}</style>';
/**
 * Put first in each page: in limnos's frame, the page's `new EventSource('events')` listens to
 * the parent instead, which forwards the PR's events from the one stream its tab holds (a browser
 * gives a host six connections, and each open stream holds one). The parent posts
 * `{ limnosViewer: 1, event, data }`; the page says `{ limnosViewer: 1, ready: true }` once it
 * listens. Opened outside a frame, the page keeps its own stream.
 */
const PARENT_EVENTS = `<script>(() => {
  if (window.parent === window) return;
  const Native = window.EventSource;
  class ParentEvents {
    constructor() {
      this.listeners = {};
      window.addEventListener('message', e => {
        const m = e.data;
        if (e.source !== window.parent || m === null || typeof m !== 'object' || m.limnosViewer !== 1 || typeof m.event !== 'string') return;
        for (const f of this.listeners[m.event] || []) f({ type: m.event, data: JSON.stringify(m.data ?? null) });
      });
      window.parent.postMessage({ limnosViewer: 1, ready: true }, '*');
    }
    addEventListener(type, f) { (this.listeners[type] = this.listeners[type] || []).push(f); }
    removeEventListener(type, f) { this.listeners[type] = (this.listeners[type] || []).filter(g => g !== f); }
    close() { this.listeners = {}; }
  }
  window.EventSource = function (url, options) { return url === 'events' ? new ParentEvents() : new Native(url, options); };
})();</script>`;
const PAGE_DIRS: Readonly<Record<ViewerPage, string>> = { classic: 'viewer', diff: 'diffview' };

/** Whether a Host header is one this server answers to (the API's guard decides). */
export type HostCheck = (host: string | undefined) => boolean;

export interface ReviewViewerOptions {
  /** How often an open page's PR is checked for a new head or ready checks. */
  readonly pollMs?: number;
  readonly heartbeatMs?: number;
  /** The secret in the path; random per server by default. */
  readonly token?: string;
}

/** Where a PR's live events go (an SSE response, or a topic of limnos's one stream). */
export interface ViewerSink {
  send(event: string, data: unknown): void;
  onClose(cleanup: () => void): void;
}

/** The pages of dyffle for PRs (a Facade over the review service, the comments and the installed pages). */
export class ReviewViewer {
  public readonly token: string;
  private readonly pages = new Map<ViewerPage, string>();
  private readonly open = new Set<() => void>();
  private readonly pollMs: number;
  private readonly heartbeatMs: number;

  constructor(
    private readonly reviews: ReviewService,
    private readonly comments: ReviewComments,
    private readonly knowsHost: HostCheck,
    options: ReviewViewerOptions = {},
  ) {
    this.token = options.token ?? randomBytes(24).toString('hex');
    this.pollMs = options.pollMs ?? 3000;
    this.heartbeatMs = options.heartbeatMs ?? 15000;
  }

  /** The paths the browser frames for a PR under a review base: the diff view (the default) and the classic map. */
  public paths(runId: string, pr: string, base: ReviewBase): { readonly diff: string; readonly classic: string } {
    const folder = `${this.prFolder(runId, pr)}${base}/`;
    return { diff: `${folder}diff`, classic: folder };
  }

  private prFolder(runId: string, pr: string): string {
    return `${VIEWER_PREFIX}/${this.token}/${encodeURIComponent(runId)}/${encodeURIComponent(pr)}/`;
  }

  public closeAll(): void {
    for (const close of [...this.open]) {
      close();
    }
  }

  public async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== VIEWER_PREFIX && !url.pathname.startsWith(`${VIEWER_PREFIX}/`)) {
      return false;
    }
    const [token = '', rawRun, rawPr, rawBase, ...rest] = url.pathname.slice(VIEWER_PREFIX.length + 1).split('/');
    if (!this.validToken(token) || !this.knowsHost(request.headers.host) || rawRun === undefined || rawPr === undefined) {
      send(response, 404, 'text/plain; charset=utf-8', 'Not found');
      return true;
    }
    let runId: string;
    let pr: string;
    try {
      runId = decodeURIComponent(rawRun);
      pr = decodeURIComponent(rawPr);
    } catch {
      send(response, 404, 'text/plain; charset=utf-8', 'Not found');
      return true;
    }
    // The page has no origin (a sandboxed frame), so every answer to it is a cross-origin one.
    response.setHeader('access-control-allow-origin', 'null');
    try {
      if (rawBase === undefined || rawBase === '') {
        // No base: the run's default, which only the review service decides.
        await this.toDefaultBase(response, url, runId, pr);
        return true;
      }
      if (!isReviewBase(rawBase)) {
        send(response, 404, 'text/plain; charset=utf-8', 'Not found');
        return true;
      }
      if (rest.length === 0) {
        // The pages link and fetch relative to the folder: `/…/base` must be `/…/base/`.
        response.writeHead(308, { location: `${url.pathname}/${url.search}` });
        response.end();
        return true;
      }
      if (request.method === 'OPTIONS') {
        response.writeHead(204, { 'access-control-allow-methods': 'GET, PUT', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' });
        response.end();
        return true;
      }
      await this.route(request, response, url, { runId, pr, base: rawBase }, rest.join('/'));
    } catch (error) {
      if (!(error instanceof ReviewBaseUnavailable)) {
        throw error;
      }
      // A base the run doesn't offer (`parent` on a run without a parent) has no pages.
      if (!response.headersSent) {
        send(response, 404, 'text/plain; charset=utf-8', error.message);
      }
    }
    return true;
  }

  /** A PR's folder without a base redirects to its folder under the run's default base. */
  private async toDefaultBase(response: ServerResponse, url: URL, runId: string, pr: string): Promise<void> {
    const found = await this.reviews.pr(runId, pr);
    if (found === undefined) {
      send(response, 404, 'text/plain; charset=utf-8', `No PR ${pr} in run ${runId}`);
      return;
    }
    response.writeHead(308, { location: `${this.prFolder(runId, pr)}${found.resolvedBase.asked}/${url.search}` });
    response.end();
  }

  private async route(request: IncomingMessage, response: ServerResponse, url: URL, at: ViewerTarget, name: string): Promise<void> {
    const { runId, pr, base } = at;
    const method = request.method ?? 'GET';
    // The comments are kept under the PR's stable key, so they stay with it when its id changes.
    const key = (await this.reviews.pr(runId, pr, base))?.key;
    if (key === undefined) {
      send(response, 404, 'text/plain; charset=utf-8', `No PR ${pr} in run ${runId}`);
      return;
    }
    if (method === 'PUT' && name === 'review.json') {
      await this.saveReview(request, response, url, at, key);
      return;
    }
    if (method !== 'GET') {
      send(response, 405, 'text/plain; charset=utf-8', 'Method not allowed');
      return;
    }
    if (name === 'events') {
      await this.events(request, response, at, key);
      return;
    }
    const index = await this.reviews.viewerIndex(runId, pr, base);
    if (index === undefined) {
      send(response, 404, 'text/plain; charset=utf-8', `No PR ${pr} in run ${runId}`);
      return;
    }
    switch (name) {
      case '':
      case 'diff':
        this.page(request, response, url, name === '' ? 'classic' : 'diff');
        return;
      case 'indexes.json':
        json(request, response, JSON.stringify([index.title]));
        return;
      case 'index.json':
        if ((url.searchParams.get('i') ?? '0') !== '0') {
          send(response, 404, 'text/plain; charset=utf-8', 'Not found');
          return;
        }
        json(request, response, index.json);
        return;
      case 'views.json':
        json(request, response, JSON.stringify({ views: prViews(index, this.comments.comments(runId, key).comments.length) }));
        return;
      case 'source.json': {
        const path = url.searchParams.get('path') ?? '';
        const text = url.searchParams.get('key') === PR_REVIEW_KEY && path !== '' ? await this.reviews.source(runId, pr, path, base) : undefined;
        if (text === undefined) {
          send(response, 404, 'text/plain; charset=utf-8', 'Not in this PR');
          return;
        }
        json(request, response, JSON.stringify({ key: PR_REVIEW_KEY, path, text }));
        return;
      }
      case 'review.json':
        if (url.searchParams.get('key') !== PR_REVIEW_KEY) {
          send(response, 404, 'text/plain; charset=utf-8', 'Not found');
          return;
        }
        json(request, response, this.comments.read(runId, key, index.baseSha));
        return;
      default:
        send(response, 404, 'text/plain; charset=utf-8', 'Not found');
    }
  }

  private page(request: IncomingMessage, response: ServerResponse, url: URL, which: ViewerPage): void {
    const app = `http://${request.headers.host ?? ''}`;
    const folder = url.pathname.endsWith('/') ? url.pathname : url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1);
    response.setHeader('content-security-policy', viewerCsp(`${app}${folder}`, app));
    send(response, 200, 'text/html; charset=utf-8', this.html(which));
  }

  private async saveReview(request: IncomingMessage, response: ServerResponse, url: URL, at: ViewerTarget, key: string): Promise<void> {
    const { runId, pr, base } = at;
    if (url.searchParams.get('key') !== PR_REVIEW_KEY) {
      send(response, 404, 'text/plain; charset=utf-8', 'Not found');
      return;
    }
    const body = await readText(request, MAX_REVIEW_BYTES);
    const index = body === undefined ? undefined : await this.reviews.viewerIndex(runId, pr, base);
    if (body === undefined || index === undefined) {
      send(response, body === undefined ? 413 : 404, 'text/plain; charset=utf-8', body === undefined ? 'Too large' : 'Not found');
      return;
    }
    try {
      this.comments.save(runId, key, body, { title: index.title, headCommit: index.headSha, baseCommit: index.baseSha }, url.searchParams.get('client') ?? undefined);
    } catch (error) {
      send(response, 400, 'text/plain; charset=utf-8', error instanceof Error ? error.message : String(error));
      return;
    }
    response.writeHead(204, { 'cache-control': 'no-store' });
    response.end();
  }

  /**
   * dyffle's live stream for one PR, for a page opened outside limnos's frame (the framed page
   * gets the same through the parent's one stream, see {@link follow}).
   */
  private async events(request: IncomingMessage, response: ServerResponse, at: ViewerTarget, key: string): Promise<void> {
    const cleanups: (() => void)[] = [];
    const sink: ViewerSink = {
      send: (event, data) => {
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      },
      onClose: cleanup => {
        cleanups.push(cleanup);
      },
    };
    const followed = await this.followKey(at, key, sink, () => {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      response.write(': limnos\n\n');
    });
    if (!followed) {
      send(response, 404, 'text/plain; charset=utf-8', 'Not found');
      return;
    }
    const heartbeat = setInterval(() => response.write(': ping\n\n'), this.heartbeatMs);
    const close = (): void => {
      clearInterval(heartbeat);
      for (const cleanup of cleanups.splice(0)) {
        cleanup();
      }
      this.open.delete(close);
      response.end();
    };
    this.open.add(close);
    request.on('close', close);
  }

  /**
   * dyffle's live events of one PR under a review base (the run's default when absent) to `sink`:
   * `status` while its checks index, `views` when the page should reload (a new head, the checks
   * ready), `review` when a page saved (under any base: the comments are one set per PR); until the
   * sink closes. False when the run has no such PR or doesn't offer the base.
   */
  public async follow(runId: string, pr: string, base: ReviewBase | undefined, sink: ViewerSink): Promise<boolean> {
    try {
      const found = await this.reviews.pr(runId, pr, base);
      return found !== undefined && await this.followKey({ runId, pr, base: found.resolvedBase.asked }, found.key, sink, () => undefined);
    } catch (error) {
      if (error instanceof ReviewBaseUnavailable) {
        return false;
      }
      throw error;
    }
  }

  private async followKey(at: ViewerTarget, key: string, sink: ViewerSink, opened: () => void): Promise<boolean> {
    const { runId, pr, base } = at;
    const first = await this.reviews.viewerIndex(runId, pr, base);
    if (first === undefined) {
      return false;
    }
    opened();
    let version = first.version;
    let building = first.checks.status === 'indexing';
    sink.send('status', { building: building ? 'checks' : null });
    let polling = false;
    const poll = setInterval(() => {
      if (polling) {
        return;
      }
      polling = true;
      void this.reviews.viewerIndex(runId, pr, base).then(now => {
        if (now === undefined) {
          return;
        }
        const indexing = now.checks.status === 'indexing';
        if (indexing !== building) {
          building = indexing;
          sink.send('status', { building: indexing ? 'checks' : null });
        }
        if (now.version !== version) {
          version = now.version;
          sink.send('views', { changed: [PR_REVIEW_KEY] });
        }
      }).catch(() => undefined).finally(() => {
        polling = false;
      });
    }, this.pollMs);
    const unsubscribe = this.comments.subscribe(saved => {
      if (saved.runId === runId && saved.pr === key) {
        sink.send('review', { key: saved.key, client: saved.client, comments: saved.comments });
      }
    });
    sink.onClose(() => {
      clearInterval(poll);
      unsubscribe();
    });
    return true;
  }

  private html(which: ViewerPage): string {
    let html = this.pages.get(which);
    if (html === undefined) {
      const root = dirname(createRequire(import.meta.url).resolve('dyffle/package.json'));
      // The frame's policy allows no network: the web fonts go, and the page falls back on the system's.
      html = readFileSync(join(root, PAGE_DIRS[which], 'index.html'), 'utf8').replace(FONT_LINKS, '').replace(/<head>/i, `<head>${PARENT_EVENTS}`);
      if (which === 'classic') {
        // A PR is one dyffle: the map opens on it, not on dyffle watch's list of branch, commits and uncommitted changes.
        html = html.replace(CHANGES_LIST_START, CHANGES_LIST_START.replace("w ? { type: 'changes' } : undefined", 'undefined')).replace('</head>', `${HIDE_CHANGES_BUTTON}</head>`);
      }
      this.pages.set(which, html);
    }
    return html;
  }

  private validToken(token: string): boolean {
    const given = Buffer.from(token);
    const own = Buffer.from(this.token);
    return given.length === own.length && timingSafeEqual(given, own);
  }
}

/**
 * The PR as dyffle watch's list of dyffles: the classic map reads a `branch` and an `uncommitted`
 * entry (and any `commit`s). A PR has one dyffle, so both are it, under its one review key; the
 * page opens on the PR and hides that list, so the second entry is only there for the page's code.
 */
function prViews(index: ViewerIndex, comments: number): readonly Record<string, unknown>[] {
  const pr = { key: PR_REVIEW_KEY, index: 0, stats: index.stats, generatedAt: index.generatedAt, sha: index.headSha };
  return [
    { ...pr, kind: 'branch', title: index.title, comments },
    { ...pr, kind: 'uncommitted', title: 'This PR', comments },
  ];
}

/** Also sent with the page, so it has no origin even when opened outside its frame. */
function viewerCsp(folderUrl: string, appUrl: string): string {
  return [
    'sandbox allow-scripts allow-forms',
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    'img-src data:',
    'font-src data:',
    `connect-src ${folderUrl}`,
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors ${appUrl}`,
  ].join('; ');
}

function send(response: ServerResponse, status: number, type: string, body: string): void {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
  response.end(body);
}

/** JSON, gzipped when large and the browser takes it: a PR's index runs to MBs and gzips to about an eighth. */
function json(request: IncomingMessage, response: ServerResponse, body: string): void {
  const accepts = /\bgzip\b/.test(String(request.headers['accept-encoding'] ?? ''));
  if (accepts && body.length >= GZIP_FROM_BYTES) {
    const zipped = gzipSync(body);
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-encoding': 'gzip', vary: 'accept-encoding', 'content-length': zipped.length });
    response.end(zipped);
    return;
  }
  send(response, 200, 'application/json; charset=utf-8', body);
}

/** The body as text; undefined when it is larger than `limit`. */
async function readText(request: IncomingMessage, limit: number): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) {
      return undefined;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
