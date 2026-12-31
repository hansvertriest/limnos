// dyffle's pages for a PR, over real HTTP, against the real engine on a throwaway project: a
// 2-slice stack whose commands (scripted, no shell) edit a plain repo.
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { request as httpRequest } from 'node:http';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createEngine } from '@limnos/engine';
import type { Index } from 'dyffle';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ScriptedExecutor, seedRepo, testProject } from '../../testing/ui-test-kit.js';
import type { TestProject } from '../../testing/ui-test-kit.js';
import { REVIEWS_DIR } from '../buddy/buddy-log-store.js';
import { AnalysisJobs } from '../review/analysis-jobs.js';
import { InlineChangeAnalyzer } from '../review/change-analyzer.js';
import { REVIEW_CACHE_DIR, ReviewCache } from '../review/review-cache.js';
import { ReviewService } from '../review/review-service.js';
import { ReviewComments } from './review-comments.js';
import { ReviewViewer } from './review-viewer.js';

const STACK = `name: stack-review
inputs:
  a: { type: git, base: main }
steps:
  - id: slice
    kind: agent
    prompt: Slice the work.
    git: { commit: none }
    outputs:
      - { name: slices, file: slices.json, type: slices }
  - id: build
    foreach:
      slices: { step: slice, output: slices }
    steps:
      - id: implement
        kind: command
        run: implement {{slice.id}}
`;

let project: TestProject;
let server: Server;
let viewer: ReviewViewer;
let comments: ReviewComments;
let port: number;
let runId: string;

beforeEach(async () => {
  project = await testProject();
  await seedRepo(project, { 'app.txt': 'one\n' });
  await writeFile(join(project.root, 'pipelines/stack-review.yaml'), STACK);
  const engine = createEngine({
    projectRoot: project.root,
    runsDir: join(project.root, 'runs'),
    overrides: {
      executors: (() => {
        const executor = new ScriptedExecutor(
          { 'implement model': { a: { 'model.txt': 'm\n' } }, 'implement api': { a: { 'api.txt': 'a\n', 'app.txt': 'two\n' } } },
          [],
          { 'Slice the work.': { 'slices.json': JSON.stringify({ slices: [{ id: 'model', title: 'Data model', description: 'd' }, { id: 'api', title: 'API', description: 'd' }] }) } },
        );
        return { command: executor, agent: executor };
      })(),
    },
  });
  const started = await engine.startRun({ pipeline: 'pipelines/stack-review.yaml', repos: { a: 'a' } });
  if (!started.ok) {
    throw new Error(JSON.stringify(started.errors));
  }
  runId = (await started.handle.done).id;
  const reviews = new ReviewService(engine, new AnalysisJobs(new InlineChangeAnalyzer(), new ReviewCache(join(project.root, REVIEW_CACHE_DIR))));
  comments = new ReviewComments(join(project.root, REVIEWS_DIR));
  viewer = new ReviewViewer(reviews, comments, host => host === `127.0.0.1:${port}`, { token: 't0ken', pollMs: 20 });
  server = createServer((request, response) => {
    void viewer.handle(request, response, new URL(request.url ?? '/', 'http://x')).then(handled => {
      if (!handled) {
        response.writeHead(418).end();
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  port = typeof address === 'object' && address !== null ? address.port : 0;
});

afterEach(async () => {
  viewer.closeAll();
  await new Promise(resolve => server.close(resolve));
  await project.remove();
});

const at = (pr: string, name = ''): string => `http://127.0.0.1:${port}${viewer.paths(runId, pr, 'run').classic}${name}`;

describe('the review viewer', () => {
  it('names the pages of a PR under its token', () => {
    expect(viewer.paths(runId, 'a:2', 'run')).toEqual({ diff: `/review-viewer/t0ken/${runId}/a%3A2/run/diff`, classic: `/review-viewer/t0ken/${runId}/a%3A2/run/` });
    expect(viewer.paths(runId, 'a:2', 'parent').classic).toBe(`/review-viewer/t0ken/${runId}/a%3A2/parent/`);
  });

  it('reads the review base from the path: a missing one redirects to the run\'s default, a bad or unoffered one is not found', async () => {
    const folder = `http://127.0.0.1:${port}/review-viewer/t0ken/${runId}/a%3A2`;
    for (const missing of [folder, `${folder}/`]) {
      const redirect = await fetch(`${missing}?x=1`, { redirect: 'manual' });
      expect(redirect.status).toBe(308);
      expect(redirect.headers.get('location')).toBe(`/review-viewer/t0ken/${runId}/a%3A2/run/?x=1`);
    }
    const slash = await fetch(`${folder}/run`, { redirect: 'manual' });
    expect(slash.status).toBe(308);
    expect(slash.headers.get('location')).toBe(`/review-viewer/t0ken/${runId}/a%3A2/run/`);
    expect((await fetch(`${folder}/main/diff`)).status).toBe(404);
    expect((await fetch(`${folder}/nope`)).status).toBe(404);
    // A run without a parent doesn't offer `parent`.
    expect((await fetch(`http://127.0.0.1:${port}${viewer.paths(runId, 'a:2', 'parent').diff}`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/review-viewer/t0ken/${runId}/b/`, { redirect: 'manual' })).status).toBe(404);
  });

  it('follows a PR under a base it offers, not under one it doesn\'t', async () => {
    const sent: string[] = [];
    const closes: (() => void)[] = [];
    const sink = { send: (event: string) => sent.push(event), onClose: (close: () => void) => closes.push(close) };
    expect(await viewer.follow(runId, 'a:2', 'run', sink)).toBe(true);
    expect(sent).toEqual(['status']);
    expect(await viewer.follow(runId, 'a:2', 'parent', sink)).toBe(false);
    for (const close of closes) {
      close();
    }
  });

  it('serves dyffle\'s pages in a sandbox that may only reach the PR\'s folder', async () => {
    const diff = await fetch(at('a:2', 'diff'));
    expect(diff.status).toBe(200);
    const html = await diff.text();
    expect(html).toContain('id="classicLink"');
    expect(html).not.toContain('fonts.googleapis');
    const csp = diff.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('sandbox allow-scripts allow-forms');
    expect(csp).toContain(`connect-src http://127.0.0.1:${port}/review-viewer/t0ken/${runId}/a%3A2/run/;`);
    expect(csp).toContain(`frame-ancestors http://127.0.0.1:${port}`);
    expect(diff.headers.get('access-control-allow-origin')).toBe('null');
    const classic = await (await fetch(at('a:2'))).text();
    expect(classic).toContain('id="diffLink"');
    // The map opens on the PR, not on dyffle watch's Changes list, and hides that list's button.
    expect(classic).not.toContain("useIndex(data, w ? { type: 'changes' } : undefined)");
    expect(classic).toContain('useIndex(data, undefined)');
    expect(classic).toContain('#changesBtn{display:none!important}');
  });

  it('serves PR 2 as a diff-only index of its own changes, and the files\' text at its head', async () => {
    expect(await (await fetch(at('a:2', 'indexes.json'))).json()).toEqual(['a · 2. API']);
    const index = await (await fetch(at('a:2', 'index.json'))).json() as Index;
    expect(index.kind).toBe('merged');
    expect(index.pr?.unindexedFiles.map(file => [file.path, file.status, file.additions, file.deletions])).toEqual([
      ['api.txt', 'added', 1, 0],
      ['app.txt', 'modified', 1, 1],
    ]);
    const first = await (await fetch(at('a:1', 'index.json'))).json() as Index;
    expect(first.pr?.unindexedFiles.map(file => file.path)).toEqual(['model.txt']);
    expect(first.pr?.headCommit).toBe(index.pr?.baseCommit);

    const views = await (await fetch(at('a:2', 'views.json'))).json() as { views: { key: string; stats: { files: number } }[] };
    // The classic map reads a branch and an uncommitted entry: both are the PR, under its one review key.
    expect(views.views).toMatchObject([
      { key: 'live', kind: 'branch', index: 0, title: 'a · 2. API', stats: { files: 2, additions: 2, deletions: 1 }, comments: 0 },
      { key: 'live', kind: 'uncommitted', index: 0, title: 'This PR' },
    ]);
    expect(views.views.every(view => typeof (view as { generatedAt?: unknown }).generatedAt === 'string')).toBe(true);
    expect(await (await fetch(`${at('a:2', 'source.json')}?key=live&path=app.txt`)).json()).toEqual({ key: 'live', path: 'app.txt', text: 'two\n' });
    // Only the PR's files: slice 1's file is not in PR 2.
    expect((await fetch(`${at('a:2', 'source.json')}?key=live&path=model.txt`)).status).toBe(404);
    expect((await fetch(at('a:2', 'index.json?i=1'))).status).toBe(404);
  });

  it('keeps a PR\'s comments under .limnos/reviews/<run>/<pr>/ and tells the other pages', async () => {
    expect(await (await fetch(`${at('a:2', 'review.json')}?key=live`)).json()).toEqual({ key: 'live', body: '', comments: [], viewed: {} });
    const events = await fetch(at('a:2', 'events'));
    const reader = events.body?.getReader();
    const review = { body: 'Looks fine', comments: [{ id: 'c1', path: 'app.txt', line: 1, side: 'RIGHT', body: 'Why two?', code: 'two', created: 1 }], viewed: {} };
    const put = await fetch(`${at('a:2', 'review.json')}?key=live&client=page1`, { method: 'PUT', body: JSON.stringify(review), headers: { origin: 'null' } });
    expect(put.status).toBe(204);
    expect(existsSync(join(project.root, REVIEWS_DIR, runId, 'a%3A2', 'dyffle', 'live.json'))).toBe(true);
    let text = '';
    while (!text.includes('event: review')) {
      const chunk = await reader?.read();
      text += new TextDecoder().decode(chunk?.value as Uint8Array | undefined);
    }
    expect(text).toContain('"client":"page1"');
    await reader?.cancel();
    const saved = await (await fetch(`${at('a:2', 'review.json')}?key=live`)).json() as { comments: unknown[]; headCommit: string };
    expect(saved.comments).toHaveLength(1);
    expect(comments.promptText(runId, 'a:2')).toBe("The user's review comments in the diff view (1 line comment):\n- Overall: Looks fine\n- [c1] app.txt line 1 on `two`: Why two?");
    expect(comments.promptText(runId, 'a:1')).toBe('');
    expect((await fetch(`${at('a:2', 'review.json')}?key=live`, { method: 'PUT', body: '{"comments": 3}' })).status).toBe(400);
    expect((await fetch(`${at('a:2', 'review.json')}?key=commit-x`)).status).toBe(404);
  });

  it('keeps the first PR\'s comments under the repo\'s key, which it had before its slice branch existed', async () => {
    const review = { body: '', comments: [{ id: 'c1', path: 'model.txt', line: 1, side: 'RIGHT', body: 'Name?', created: 1 }], viewed: {} };
    expect((await fetch(`${at('a:1', 'review.json')}?key=live`, { method: 'PUT', body: JSON.stringify(review) })).status).toBe(204);
    expect(existsSync(join(project.root, REVIEWS_DIR, runId, 'a', 'dyffle', 'live.json'))).toBe(true);
    expect(comments.promptText(runId, 'a')).toContain('[c1] model.txt line 1: Name?');
    // `a` (its id before the slices) still finds PR 1 and its comments.
    expect((await (await fetch(`${at('a', 'review.json')}?key=live`)).json() as { comments: unknown[] }).comments).toHaveLength(1);
    expect(await (await fetch(at('a', 'indexes.json'))).json()).toEqual(['a · 1. Data model']);
  });

  it('answers 404 without the token, for a foreign Host and for an unknown PR', async () => {
    expect((await fetch(`http://127.0.0.1:${port}/review-viewer/nope/${runId}/a%3A2/diff`)).status).toBe(404);
    expect((await fetch(at('b', 'diff'))).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/review-viewer/t0ken/no-run/a/diff`)).status).toBe(404);
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, path: viewer.paths(runId, 'a:2', 'run').diff, headers: { host: 'evil.example' } }, response => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on('error', reject);
      request.end();
    });
    expect(status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/elsewhere`)).status).toBe(418);
    const preflight = await fetch(at('a:2', 'review.json'), { method: 'OPTIONS' });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, PUT');
  });
});
