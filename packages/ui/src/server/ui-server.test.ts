// The UI server against the real engine on a throwaway project, over real HTTP on an ephemeral
// port. Steps run through a gated stub executor: no shell commands, no Agent SDK.
import { execFileSync } from 'node:child_process';
import { Agent, request as httpRequest } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createEngine } from '@limnos/engine';
import type { EngineConfig } from '@limnos/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_SHOWN_BYTES, routes } from '../contract/ui-api-contract.js';
import type { ApiError, RepoBranches, BuddyFrame, BuddyView, FixesMarkdown, RunFixes, NodeContextEntry, NodeLog, NodeOutput, OutputReview, PipelineEntry, PrReview, RunListFrame, RunReview, RunStreamFrame, RunView, SpeechStatus, StartedRun, StepProvenance, StepReviewList, StreamFrame, StreamTopic } from '../contract/ui-api-contract.js';
import { FakeBuddyAgent, says } from '../testing/fake-buddy-agent.js';
import { GatedExecutor, SseReader, testProject } from '../testing/ui-test-kit.js';
import type { SseFrame, TestProject } from '../testing/ui-test-kit.js';
import { startUiServer } from './ui-server.js';
import type { UiServer } from './ui-server.js';
import { UPLOADS_DIR } from './upload-stager.js';

let project: TestProject;
let executor: GatedExecutor;
let config: EngineConfig;
let server: UiServer;
let base: string;
let buddyAgent: FakeBuddyAgent;

/** A step to pause after (`wait`, held by the gate) and one to pause before. */
const PAUSE_PIPELINE = `name: ui-pause
inputs:
  a: { type: git, base: main }
steps:
  - id: wait
    kind: command
    run: echo wait
    git: { commit: none }
  - id: last
    kind: command
    # The gated executor holds a command with "wait" in it while closed.
    run: echo last wait
    git: { commit: none }
`;

/** An agent step with an md and a slices output, for the Steps group. */
const STEPS_PIPELINE = `name: ui-steps
inputs:
  a: { type: git, base: main }
steps:
  - id: scope
    kind: agent
    prompt: Scope run {{run.id}} please
    git: { commit: none }
    outputs:
      - { name: scope, file: scope.md, type: md }
      - { name: slices, file: slices.json, type: slices }
`;

/** An agent step whose context is a text input (so the engine writes `context/input-note.txt`) and an md output. */
const LARGE_PIPELINE = `name: ui-large
inputs:
  a: { type: git, base: main }
  note: { type: text }
steps:
  - id: dump
    kind: agent
    prompt: "Dump {{inputs.note}}"
    git: { commit: none }
    context:
      - input: note
    outputs:
      - { name: dump, file: dump.md, type: md }
`;

beforeEach(async () => {
  project = await testProject();
  executor = new GatedExecutor();
  config = { projectRoot: project.root, runsDir: join(project.root, 'runs'), overrides: { executors: { command: executor, agent: executor } } };
  buddyAgent = new FakeBuddyAgent();
  server = await startUiServer({ config, port: 0, pollMs: 50, heartbeatMs: 1000, buddyAgent });
  base = server.url.replace(/\/$/, '');
});

afterEach(async () => {
  executor.open();
  await server.close();
  await project.remove();
});

async function call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body !== undefined && !(body instanceof FormData) ? { 'content-type': 'application/json', ...headers } : headers,
    ...body instanceof FormData ? { body } : body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  return { status: response.status, body: await response.json() as T };
}

async function startDemo(): Promise<string> {
  const started = await call<StartedRun>('POST', routes.runs(), { pipeline: 'pipelines/ui-demo.yaml', repos: { a: 'a' }, inputs: { note: 'hey' } });
  expect(started.status).toBe(201);
  return started.body.runId;
}

/** A finished run of {@link STEPS_PIPELINE}: its `scope` step wrote a two-line `scope.md` and a slice list. */
async function startSteps(): Promise<string> {
  await writeFile(join(project.root, 'pipelines/ui-steps.yaml'), STEPS_PIPELINE);
  executor.files.set('scope.md', '# Scope\nOnly the API.\n');
  executor.files.set('slices.json', JSON.stringify({ slices: [{ id: 'api', title: 'API', description: 'The API.' }] }));
  const started = await call<StartedRun>('POST', routes.runs(), { pipeline: 'pipelines/ui-steps.yaml', repos: { a: 'a' } });
  expect(started.status).toBe(201);
  const view = await settle(started.body.runId);
  expect(view.run.status).toBe('succeeded');
  return started.body.runId;
}

async function settle(runId: string): Promise<RunView> {
  for (;;) {
    const view = await call<RunView>('GET', routes.run(runId));
    if (view.body.run.status !== 'running') {
      return view.body;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** A raw request, so Host and Origin can be anything. */
function raw(path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: server.port, path, headers }, response => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end();
  });
}

describe('the UI server', () => {
  it('serves the static bundle on 127.0.0.1, index.html for unknown paths, never files outside it', async () => {
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const page = await fetch(base);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('Limnos');
    expect(await (await fetch(`${base}/runs/whatever`)).text()).toContain('Limnos');
    expect(await (await fetch(`${base}/..%2F..%2Fpackage.json`)).text()).toContain('<!doctype html>');
  });

  it('refuses requests whose Host or Origin is not its own', async () => {
    const host = `127.0.0.1:${server.port}`;
    expect(await raw('/api/runs', { host })).toBe(200);
    expect(await raw('/api/runs', { host: `localhost:${server.port}`, origin: `http://localhost:${server.port}` })).toBe(200);
    expect(await raw('/api/runs', { host, origin: 'http://evil.example' })).toBe(403);
    expect(await raw('/api/runs', { host: `evil.example:${server.port}` })).toBe(403);
    expect(await raw('/', { host: 'attacker.test' })).toBe(403);
    const post = await call<ApiError>('POST', routes.runs(), { pipeline: 'pipelines/ui-demo.yaml' }, { origin: 'http://evil.example' });
    expect(post.status).toBe(403);
    expect(await readdir(project.root)).not.toContain('runs');
  });

  it('serves extra static folders after its own files, behind the same guard', async () => {
    const extra = join(project.root, 'notch-static');
    await mkdir(extra);
    await writeFile(join(extra, 'notch.html'), '<p>the notch</p>');
    const withNotch = await startUiServer({ config, port: 0, open: false, extraStaticDirs: [extra], buddyAgent });
    try {
      const notchBase = withNotch.url.replace(/\/$/, '');
      expect(await (await fetch(`${notchBase}/notch.html`)).text()).toBe('<p>the notch</p>');
      expect(await (await fetch(`${notchBase}/`)).text()).toContain('Limnos');
      const status = await new Promise<number>((resolve, reject) => {
        const request = httpRequest({ host: '127.0.0.1', port: withNotch.port, path: '/notch.html', headers: { host: 'attacker.test' } }, response => {
          response.resume();
          resolve(response.statusCode ?? 0);
        });
        request.on('error', reject);
        request.end();
      });
      expect(status).toBe(403);
    } finally {
      await withNotch.close();
    }
  });

  it('serves the speech routes behind the same guard; no services configured means no voice', async () => {
    const host = `127.0.0.1:${server.port}`;
    expect(await call<SpeechStatus>('GET', routes.speech())).toEqual({ status: 200, body: { transcribe: false, speak: false, rundown: false } });
    expect(await raw(routes.speech(), { host, origin: 'http://evil.example' })).toBe(403);
    expect((await call<ApiError>('POST', routes.speechSpeak(), { text: 'hi' })).status).toBe(503);
  });

  it('lists and validates pipelines, with 422 and line numbers for a broken one', async () => {
    const pipelines = await call<PipelineEntry[]>('GET', routes.pipelines());
    expect(pipelines.body.map(entry => [entry.path, entry.valid, entry.name])).toEqual([
      ['pipelines/broken.yaml', false, undefined],
      ['pipelines/ui-demo.yaml', true, 'ui-demo'],
    ]);
    expect(pipelines.body[1]?.inputs.map(input => input.name)).toEqual(['note', 'a']);
    expect(pipelines.body[1]?.steps).toEqual([{ id: 'first', kind: 'command' }, { id: 'wait', kind: 'command' }]);
    expect(pipelines.body[0]?.steps).toEqual([]);
    const valid = await call<PipelineEntry>('POST', routes.validate(), { path: 'pipelines/ui-demo.yaml' });
    expect(valid).toMatchObject({ status: 200, body: { valid: true, name: 'ui-demo' } });
    const broken = await call<{ errors: { line?: number }[] }>('POST', routes.validate(), { path: 'pipelines/broken.yaml' });
    expect(broken.status).toBe(422);
    expect(broken.body.errors[0]?.line).toEqual(expect.any(Number));
    expect((await call('POST', routes.validate(), {})).status).toBe(400);
    expect((await call('GET', '/api/nope')).status).toBe(404);
    expect((await call('DELETE', routes.runs())).status).toBe(405);
  });

  it('starts a run, answers 422 for a bad request, and reads the run, its nodes and pipeline back', async () => {
    const bad = await call<{ errors: { code: string }[] }>('POST', routes.runs(), { pipeline: 'pipelines/ui-demo.yaml' });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.map(error => error.code)).toContain('missing-repo');
    expect((await call('POST', routes.runs(), { pipeline: 7 })).status).toBe(400);

    const runId = await startDemo();
    const view = await settle(runId);
    expect(view.run.status).toBe('succeeded');
    expect(view.nodes.map(node => [node.label, node.status])).toEqual([['first', 'succeeded'], ['wait', 'succeeded']]);
    expect(view.owned).toBe(false);
    expect(view.refs).toEqual(expect.objectContaining({ a: expect.any(Object) as unknown }));
    expect((await call<{ id: string }[]>('GET', `${routes.runs()}?limit=5`)).body.map(run => run.id)).toEqual([runId]);
    expect((await call('GET', `${routes.runs()}?limit=0`)).status).toBe(400);
    expect((await call('GET', routes.run('20261224-0000-abc'))).status).toBe(404);

    expect((await call<NodeLog>('GET', routes.logs(runId, 'first', 'stdout'))).body).toEqual({ stream: 'stdout', text: 'ran echo first hey\n' });
    expect((await call<NodeLog>('GET', routes.logs(runId, 'first', 'stderr'))).body).toEqual({ stream: 'stderr', text: null });
    expect((await call('GET', routes.transcript(runId, 'first'))).body).toEqual([{ type: 'log', stream: 'stdout', text: 'ran echo first hey\n' }]);
    expect((await call('GET', routes.context(runId, 'first'))).body).toEqual([]);
    expect((await call('GET', routes.context(runId, 'nope'))).status).toBe(404);
    expect((await call('GET', routes.context(runId, 'Bad Path!'))).status).toBe(400);
    expect((await call('GET', routes.output(runId, 'first', 'nope'))).status).toBe(404);
    expect((await call('GET', routes.extraContext(runId))).body).toEqual([]);
    expect((await call<{ valid: boolean; pipeline: { name: string } }>('GET', routes.runPipeline(runId))).body).toMatchObject({ valid: true, pipeline: { name: 'ui-demo' } });
  });

  it('lists a repo\'s branches: 422 on `path` for a non-repo, 400 without a path', async () => {
    const env = { ...process.env };
    delete env['GIT_DIR'];
    delete env['GIT_WORK_TREE'];
    execFileSync('git', ['branch', 'feature-x'], { cwd: join(project.root, 'a'), env });
    const listed = await call<RepoBranches>('GET', routes.branches('a'));
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ path: join(project.root, 'a'), current: 'main', remote: [] });
    expect([...listed.body.local].sort()).toEqual(['feature-x', 'main']);
    const notRepo = await call<{ errors: { path: string }[] }>('GET', routes.branches('pipelines'));
    expect(notRepo.status).toBe(422);
    expect(notRepo.body.errors.map(error => error.path)).toEqual(['path']);
    expect((await call('GET', '/api/repos/branches')).status).toBe(400);
  });

  it('starts a run from the base `bases` names, and answers 422 on `bases.<repo>` for a ref git can\'t resolve', async () => {
    const env = { ...process.env };
    delete env['GIT_DIR'];
    delete env['GIT_WORK_TREE'];
    const repo = join(project.root, 'a');
    execFileSync('git', ['checkout', '--quiet', '-b', 'feature-x'], { cwd: repo, env });
    await writeFile(join(repo, 'feature.md'), 'x');
    execFileSync('git', ['add', '--all'], { cwd: repo, env });
    execFileSync('git', ['commit', '--quiet', '-m', 'feature'], { cwd: repo, env });
    const featureSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env }).toString().trim();
    execFileSync('git', ['checkout', '--quiet', 'main'], { cwd: repo, env });

    const bad = await call<{ errors: { path: string }[] }>('POST', routes.runs(), { pipeline: 'pipelines/ui-demo.yaml', repos: { a: 'a' }, inputs: { note: 'hey' }, bases: { a: 'nope' } });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.map(error => error.path)).toContain('bases.a');

    const started = await call<StartedRun>('POST', routes.runs(), { pipeline: 'pipelines/ui-demo.yaml', repos: { a: 'a' }, inputs: { note: 'hey' }, bases: { a: 'feature-x' } });
    expect(started.status).toBe(201);
    const view = await settle(started.body.runId);
    expect(view.run.repos['a']).toMatchObject({ base: 'feature-x', baseSha: featureSha });
  });

  it('previews and starts a rerun with extra context from JSON and uploaded files, then removes the staged uploads', async () => {
    const parent = await startDemo();
    await settle(parent);
    const badFrom = await call<{ errors: { path: string }[] }>('POST', routes.rerunPreview(parent), { from: 'a:b:c' });
    expect(badFrom.status).toBe(422);
    expect(badFrom.body.errors[0]?.path).toBe('from');
    expect((await call<{ errors: { code: string }[] }>('POST', routes.rerun(parent), { from: 'nope' })).status).toBe(422);
    for (const route of [routes.rerunPreview(parent), routes.rerun(parent)]) {
      const patchWithFixes = await call<{ errors: { path: string; message: string }[] }>('POST', route, { from: 'wait', mode: 'patch', pipelineDir: '.limnos/reviews/x/suggested-pipeline' });
      expect(patchWithFixes.status).toBe(422);
      expect(patchWithFixes.body.errors[0]?.path).toBe('mode');
      expect(patchWithFixes.body.errors[0]?.message).toMatch(/is a Reforge/);
    }

    await writeFile(join(project.root, 'notes.md'), 'use JWT');
    const form = new FormData();
    form.set('request', JSON.stringify({ from: 'wait', contextTexts: ['be brief'], contextFiles: ['notes.md'] }));
    form.append('files', new Blob(['uploaded text']), 'upload.md');
    const preview = await call<{ nodes: { path: string; action: string }[]; extraContext: unknown[] }>('POST', routes.rerunPreview(parent), form);
    expect(preview.status).toBe(200);
    expect(preview.body.nodes.map(node => [node.path, node.action])).toEqual([['first', 'reuse'], ['wait', 'run']]);
    expect(preview.body.extraContext).toHaveLength(3);

    const again = new FormData();
    again.set('request', JSON.stringify({ from: 'wait', mode: 'reforge', contextTexts: ['be brief'] }));
    again.append('files', new Blob(['uploaded text']), 'upload.md');
    const started = await call<StartedRun>('POST', routes.rerun(parent), again);
    expect(started.status).toBe(201);
    const child = await settle(started.body.runId);
    expect(child.run).toMatchObject({ parent, from: 'wait', mode: 'reforge' });
    const items = (await call<{ entry: { kind: string; source?: string }; text?: string }[]>('GET', routes.extraContext(child.run.id))).body;
    expect(items.map(item => [item.entry.kind, item.text])).toEqual([['text', 'be brief'], ['file', 'uploaded text']]);
    // The run records where the upload came from, not the staged temp path that is gone by now.
    expect(items[1]?.entry.source).toBe('upload:upload.md');
    expect(child.run.extraContext.find(entry => entry.kind === 'file')).toMatchObject({ source: 'upload:upload.md' });
    expect(existsSync(join(project.root, UPLOADS_DIR)) ? await readdir(join(project.root, UPLOADS_DIR)) : []).toEqual([]);
  });

  it('cancels a run it owns, and refuses to cancel one started elsewhere', async () => {
    executor.close();
    const runId = await startDemo();
    await waitFor(async () => (await call<RunView>('GET', routes.run(runId))).body.nodes.some(node => node.path === 'wait' && node.status === 'running'));
    expect((await call<RunView>('GET', routes.run(runId))).body.owned).toBe(true);

    const terminal = createEngine(config);
    const elsewhere = await terminal.startRun({ pipeline: 'pipelines/ui-demo.yaml', repos: { a: 'a' } });
    if (!elsewhere.ok) {
      throw new Error(JSON.stringify(elsewhere.errors));
    }
    const foreign = elsewhere.handle.runId;
    await waitFor(async () => (await call<RunView>('GET', routes.run(foreign))).status === 200);
    expect((await call<RunView>('GET', routes.run(foreign))).body.owned).toBe(false);
    const refused = await call<ApiError>('POST', routes.cancel(foreign));
    expect(refused.status).toBe(409);

    expect((await call('POST', routes.cancel(runId), { force: 'yes' })).status).toBe(400);
    const cancelled = await call('POST', routes.cancel(runId));
    expect(cancelled).toEqual({ status: 202, body: { runId, cancelled: true, force: false } });
    const view = await settle(runId);
    expect(view.run).toMatchObject({ status: 'failed', error: 'the run was cancelled' });
    expect((await call('POST', routes.cancel(runId))).status).toBe(409);

    elsewhere.handle.cancel();
    await elsewhere.handle.done;
  });

  it('pauses an owned run after its current step, withdraws and renews the request, and resumes it in place on the same stream', async () => {
    executor.close();
    await writeFile(join(project.root, 'pipelines/ui-pause.yaml'), PAUSE_PIPELINE);
    const started = await call<StartedRun>('POST', routes.runs(), { pipeline: 'pipelines/ui-pause.yaml', repos: { a: 'a' } });
    const runId = started.body.runId;
    await waitFor(async () => (await call<RunView>('GET', routes.run(runId))).body.nodes.some(node => node.path === 'wait' && node.status === 'running'));
    const { reader } = await SseReader.open(`${base}${routes.runEvents(runId)}`);
    expect((await reader.next())?.event).toBe('snapshot');

    expect((await call('POST', routes.pause(runId), { cancel: 'yes' })).status).toBe(400);
    expect(await call('POST', routes.pause(runId))).toEqual({ status: 202, body: { runId, pauseRequested: true } });
    expect((await call<RunView>('GET', routes.run(runId))).body.pauseRequested).toBe(true);
    expect(await call('POST', routes.pause(runId), { cancel: true })).toEqual({ status: 202, body: { runId, pauseRequested: false } });
    expect((await call<RunView>('GET', routes.run(runId))).body.pauseRequested).toBe(false);
    expect((await call<ApiError>('POST', routes.resume(runId))).status).toBe(409);
    expect((await call('POST', routes.pause(runId))).status).toBe(202);
    executor.open();

    const paused = await settle(runId);
    expect(paused.run).toMatchObject({ status: 'paused', pausedBefore: 'last' });
    expect(paused).toMatchObject({ owned: false, pauseRequested: false });
    expect(paused.nodes.map(node => [node.path, node.status])).toEqual([['wait', 'succeeded'], ['last', 'pending']]);
    expect((await call<RunReview>('GET', routes.review(runId))).body.partial).toBe(true);
    // The stream stays open past the pause: the event, then a polled snapshot of the paused run.
    const seen: SseFrame[] = [];
    while (!seen.some(frame => frame.event === 'snapshot' && (frame.data as Extract<RunStreamFrame, { type: 'snapshot' }>).view.run.status === 'paused')) {
      const frame = await reader.next();
      expect(frame?.event).not.toBe('end');
      seen.push(frame as SseFrame);
    }
    expect(seen.some(frame => frame.event === 'event' && (frame.data as Extract<RunStreamFrame, { type: 'event' }>).event.type === 'RunPaused')).toBe(true);

    expect((await call<ApiError>('POST', routes.pause(runId))).status).toBe(409);
    expect((await call<ApiError>('POST', routes.pause('20261224-0000-abc'))).status).toBe(404);
    expect((await call<ApiError>('POST', routes.resume('20261224-0000-abc'))).status).toBe(404);
    // The resumed step is held until the stream has switched to live, however long its poll takes.
    executor.close();
    expect(await call('POST', routes.resume(runId))).toEqual({ status: 202, body: { runId } });
    expect((await call<ApiError>('POST', routes.resume(runId))).status).toBe(409);

    // Followed live again: a fresh snapshot of the owned run, its events from RunResumed on, then end.
    let live: SseFrame | undefined;
    while (live === undefined) {
      const frame = await reader.next();
      expect(frame?.event).not.toBe('end');
      if (frame?.event === 'snapshot' && (frame.data as Extract<RunStreamFrame, { type: 'snapshot' }>).view.owned) {
        live = frame;
      }
    }
    executor.open();
    const rest = await reader.rest();
    expect(rest.at(-1)).toEqual({ event: 'end', data: { type: 'end', status: 'succeeded' } });
    const done = await settle(runId);
    expect(done.run.status).toBe('succeeded');
    expect(done.nodes.map(node => node.status)).toEqual(['succeeded', 'succeeded']);
  });

  it('starts a run with pauseAfter, names the target while it is pending, and pauses after that step', async () => {
    executor.close();
    await writeFile(join(project.root, 'pipelines/ui-pause.yaml'), PAUSE_PIPELINE);
    const invalid = await call<ApiError>('POST', routes.runs(), { pipeline: 'pipelines/ui-pause.yaml', repos: { a: 'a' }, pauseAfter: 'nope' });
    expect(invalid.status).toBe(422);
    const started = await call<StartedRun>('POST', routes.runs(), { pipeline: 'pipelines/ui-pause.yaml', repos: { a: 'a' }, pauseAfter: 'wait' });
    expect(started.status).toBe(201);
    const runId = started.body.runId;
    await waitFor(async () => (await call<RunView>('GET', routes.run(runId))).body.nodes.some(node => node.path === 'wait' && node.status === 'running'));
    const pending = (await call<RunView>('GET', routes.run(runId))).body;
    expect(pending).toMatchObject({ pauseAfter: 'wait', pauseRequested: false });
    executor.open();

    const paused = await settle(runId);
    expect(paused.run).toMatchObject({ status: 'paused', pausedBefore: 'last' });
    expect(paused.pauseAfter).toBeUndefined();
    expect(paused.nodes.map(node => [node.path, node.status])).toEqual([['wait', 'succeeded'], ['last', 'pending']]);
  });

  it('cancels a paused run, even one this server does not follow', async () => {
    executor.close();
    await writeFile(join(project.root, 'pipelines/ui-pause.yaml'), PAUSE_PIPELINE);
    const started = await call<StartedRun>('POST', routes.runs(), { pipeline: 'pipelines/ui-pause.yaml', repos: { a: 'a' } });
    const runId = started.body.runId;
    await waitFor(async () => (await call<RunView>('GET', routes.run(runId))).body.nodes.some(node => node.path === 'wait' && node.status === 'running'));
    expect((await call('POST', routes.pause(runId))).status).toBe(202);
    executor.open();
    expect((await settle(runId)).run.status).toBe('paused');

    expect(await call('POST', routes.cancel(runId))).toEqual({ status: 202, body: { runId, cancelled: true, force: false } });
    const view = await settle(runId);
    expect(view.run).toMatchObject({ status: 'failed', error: 'the run was cancelled' });
    expect(view.nodes.map(node => [node.path, node.status])).toEqual([['wait', 'succeeded'], ['last', 'skipped']]);
    expect((await call('POST', routes.cancel(runId))).status).toBe(409);
  });

  it('at start, ends a run whose process died mid-run, and leaves one a live process runs; the run stream then ends', async () => {
    executor.close();
    const here = hostname();
    // Two `limnos run` processes in a terminal: 4242 is killed mid-run, 4343 still runs.
    const terminal = (pid: number) => createEngine({ ...config, overrides: { ...config.overrides, processes: { self: { pid, host: here }, isAlive: () => true } } });
    const started = await Promise.all([4242, 4343].map(pid => terminal(pid).startRun({ pipeline: 'pipelines/ui-demo.yaml', repos: { a: 'a' } })));
    const [dead, live] = started.map(result => {
      if (!result.ok) {
        throw new Error(JSON.stringify(result.errors));
      }
      return result.handle;
    });
    if (dead === undefined || live === undefined) {
      throw new Error('no runs');
    }
    for (const handle of [dead, live]) {
      await waitFor(async () => (await call<RunView>('GET', routes.run(handle.runId))).body.nodes.some(node => node.path === 'wait' && node.status === 'running'));
    }
    await server.close();
    server = await startUiServer({
      config: { ...config, overrides: { ...config.overrides, processes: { self: { pid: process.pid, host: here }, isAlive: pid => pid !== 4242 } } },
      port: 0, pollMs: 50, heartbeatMs: 1000, buddyAgent,
    });
    base = server.url.replace(/\/$/, '');
    const ended = await call<RunView>('GET', routes.run(dead.runId));
    expect(ended.body.run).toMatchObject({ status: 'failed', error: "the run's process ended before it finished" });
    expect(ended.body.nodes.find(node => node.path === 'wait')).toMatchObject({ status: 'failed' });
    expect(ended.body.nodes.filter(node => node.status === 'pending')).toEqual([]);
    expect((await call<RunView>('GET', routes.run(live.runId))).body.run.status).toBe('running');
    expect((await call<RunReview>('GET', routes.review(dead.runId))).body.partial).toBe(false);
    const { reader } = await SseReader.open(`${base}${routes.runEvents(dead.runId)}`);
    const frames = await reader.rest();
    expect(frames.at(-1)).toMatchObject({ event: 'end', data: { type: 'end', status: 'failed' } });
    live.cancel();
    await live.done;
  });

  it('force-cancels an owned run: the current step is killed and the run saved as cancelled', async () => {
    executor.close();
    const runId = await startDemo();
    await waitFor(async () => (await call<RunView>('GET', routes.run(runId))).body.nodes.some(node => node.path === 'wait' && node.status === 'running'));
    const forced = await call('POST', routes.cancel(runId), { force: true });
    expect(forced).toEqual({ status: 202, body: { runId, cancelled: true, force: true } });
    const view = await settle(runId);
    expect(view.run).toMatchObject({ status: 'failed', error: 'the run was cancelled' });
  });

  it('streams an owned run: a snapshot, then every later event with its seq as the SSE id, then end; resumes after Last-Event-ID', async () => {
    executor.close();
    const runId = await startDemo();
    const { status, reader } = await SseReader.open(`${base}${routes.runEvents(runId)}`);
    expect(status).toBe(200);
    const first = await reader.next();
    expect(first?.event).toBe('snapshot');
    const snapshot = first?.data as Extract<RunStreamFrame, { type: 'snapshot' }>;
    expect(snapshot.view.run.id).toBe(runId);
    expect(snapshot.view.owned).toBe(true);
    expect(first?.id).toBe(String(snapshot.seq));
    executor.open();
    const rest = await reader.rest();
    const events = rest.filter(frame => frame.event === 'event');
    const seqs = events.map(frame => (frame.data as Extract<RunStreamFrame, { type: 'event' }>).event.seq);
    expect(seqs[0]).toBe(snapshot.seq + 1);
    expect(seqs).toEqual(seqs.map((_, i) => snapshot.seq + 1 + i));
    expect(events.map(frame => frame.id)).toEqual(seqs.map(String));
    expect(rest.at(-1)).toEqual({ event: 'end', data: { type: 'end', status: 'succeeded' } });
  });

  it('resumes a live stream after Last-Event-ID without a snapshot', async () => {
    executor.close();
    const runId = await startDemo();
    await waitFor(async () => (await call<RunView>('GET', routes.run(runId))).body.nodes.some(node => node.path === 'wait' && node.status === 'running'));
    const { reader } = await SseReader.open(`${base}${routes.runEvents(runId)}`, { 'last-event-id': '2' });
    const first = await reader.next();
    expect(first?.event).toBe('event');
    expect((first?.data as Extract<RunStreamFrame, { type: 'event' }>).event.seq).toBe(3);
    expect(first?.id).toBe('3');
    executor.open();
    expect((await reader.rest()).at(-1)?.event).toBe('end');
  });

  it('polls a run it does not own and sends a fresh snapshot when it changes, then end', async () => {
    executor.close();
    const terminal = createEngine(config);
    const started = await terminal.startRun({ pipeline: 'pipelines/ui-demo.yaml', repos: { a: 'a' } });
    if (!started.ok) {
      throw new Error(JSON.stringify(started.errors));
    }
    const runId = started.handle.runId;
    await waitFor(async () => (await call<RunView>('GET', routes.run(runId))).body.nodes.some(node => node.path === 'wait' && node.status === 'running'));
    const { reader } = await SseReader.open(`${base}${routes.runEvents(runId)}`);
    const first = await reader.next();
    expect(first).toMatchObject({ event: 'snapshot', data: { view: { owned: false, run: { status: 'running' } } } });
    expect(first?.id).toBeUndefined();
    executor.open();
    await started.handle.done;
    const rest = await reader.rest();
    expect(rest.at(-2)).toMatchObject({ event: 'snapshot', data: { view: { run: { status: 'succeeded' } } } });
    expect(rest.at(-1)).toEqual({ event: 'end', data: { type: 'end', status: 'succeeded' } });
    expect((await SseReader.open(`${base}${routes.runEvents('20261224-0000-abc')}`)).status).toBe(404);
  });

  it('streams the run list: first the list, then again when a run starts', async () => {
    const { reader } = await SseReader.open(`${base}${routes.runListEvents()}`);
    expect(await reader.next()).toEqual({ event: 'runs', data: { type: 'runs', runs: [] } satisfies RunListFrame });
    const runId = await startDemo();
    for (;;) {
      const frame = await reader.next();
      const runs = (frame?.data as RunListFrame).runs;
      if (runs.some(run => run.id === runId)) {
        break;
      }
    }
    reader.close();
  });

  it('multiplexes every topic of a tab on one stream: three review tabs and an API call fit in six connections', async () => {
    const runId = await startDemo();
    await settle(runId);
    buddyAgent.then(says('Hi.'), says('Hi.'), says('Hi.'));
    const topics: StreamTopic[] = [{ kind: 'runs' }, { kind: 'run', runId }, { kind: 'buddy', runId, pr: 'a' }, { kind: 'viewer', runId, pr: 'a' }, { kind: 'viewer', runId, pr: 'a', base: 'run' }];
    // A browser's limit: six sockets to the host, kept by streams for as long as they are open.
    const agent = new Agent({ keepAlive: true, maxSockets: 6 });
    const tabs = await Promise.all([0, 1, 2].map(() => SseReader.openWith(agent, server.port, routes.stream(topics))));
    for (const { status, reader: tab } of tabs) {
      expect(status).toBe(200);
      const seen = new Set<string>();
      while (!['runs', `run:${runId}`, `buddy:${runId}:a`, `viewer:${runId}:a`, `viewer:${runId}:a:run`].every(key => seen.has(key))) {
        const frame = await tab.next();
        expect(frame).toBeDefined();
        seen.add((frame?.data as StreamFrame).topic);
      }
    }
    const started = Date.now();
    const answer = await new Promise<number>((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port: server.port, path: routes.runs(), agent }, response => {
        response.resume();
        resolve(response.statusCode ?? 0);
      }).on('error', reject).end();
    });
    expect(answer).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
    for (const { reader: tab } of tabs) {
      tab.close();
    }
    agent.destroy();
  });

  it('ends a finished run\'s topic with closed, reports an unknown topic as missing, and refuses a bad topic list', async () => {
    const runId = await startDemo();
    await settle(runId);
    const { reader } = await SseReader.open(`${base}${routes.stream([{ kind: 'run', runId }, { kind: 'run', runId: 'no-such-run' }])}`);
    const frames: StreamFrame[] = [];
    while (!frames.some(frame => frame.type === 'closed' && frame.topic === `run:${runId}`) || !frames.some(frame => frame.type === 'closed' && frame.missing)) {
      const frame = await reader.next();
      expect(frame).toBeDefined();
      frames.push(frame?.data as StreamFrame);
    }
    expect(frames.find(frame => frame.type === 'closed' && frame.missing)).toEqual({ type: 'closed', topic: 'run:no-such-run', missing: true });
    expect(frames.some(frame => frame.type === 'frame' && frame.topic === `run:${runId}` && frame.event === 'snapshot')).toBe(true);
    reader.close();
    expect((await fetch(`${base}/api/stream`)).status).toBe(400);
    expect((await fetch(`${base}/api/stream?t=nope`)).status).toBe(400);
    expect((await fetch(`${base}${routes.stream(Array.from({ length: 9 }, () => ({ kind: 'runs' as const })))}`)).status).toBe(400);
  });

  it('answers the PR review of a run and of one repo, 404 for an unknown run or repo', async () => {
    const runId = await startDemo();
    await settle(runId);
    const list = await call<RunReview>('GET', routes.review(runId));
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ runId, runStatus: 'succeeded', partial: false });
    expect(list.body.prs).toHaveLength(1);
    expect(list.body.prs[0]).toMatchObject({ repo: 'a', base: 'main', commits: 0, files: 0, steps: [], checks: { status: 'unsupported' } });
    // dyffle's pages for it, outside /api: the sandboxed page's `Origin: null` passes, a foreign Host does not.
    const viewer = list.body.prs[0]?.viewer;
    expect(viewer?.diff).toMatch(new RegExp(`^/review-viewer/[0-9a-f]{48}/${runId}/a/run/diff$`));
    expect(await raw(viewer?.diff ?? '', { host: `127.0.0.1:${server.port}`, origin: 'null' })).toBe(200);
    expect(await raw(viewer?.diff ?? '', { host: `evil.example:${server.port}` })).toBe(404);
    expect(await raw(`/review-viewer/${'0'.repeat(48)}/${runId}/a/run/diff`, { host: `127.0.0.1:${server.port}` })).toBe(404);
    const pr = await call<PrReview>('GET', routes.prReview(runId, 'a'));
    expect(pr.status).toBe(200);
    expect(pr.body.summary.viewer).toEqual(viewer);
    expect(pr.body).toMatchObject({ runId, steps: [], commits: [], files: [], findings: [] });
    expect((await call<ApiError>('GET', routes.prReview(runId, 'nope'))).status).toBe(404);
    expect((await call<ApiError>('GET', routes.review('no-such-run'))).status).toBe(404);
    expect((await call<ApiError>('POST', routes.review(runId))).status).toBe(405);
  });

  it('takes a review base on the review routes: 400 for an unknown one, 422 for parent on a run without a parent', async () => {
    const runId = await startDemo();
    await settle(runId);
    const list = await call<RunReview>('GET', routes.review(runId, 'run'));
    expect(list.status).toBe(200);
    expect(list.body.base).toEqual({ offered: false, default: 'run', shown: 'run' });
    expect(list.body.prs[0]?.resolvedBase).toMatchObject({ asked: 'run', used: 'run' });
    expect((await call<PrReview>('GET', routes.prReview(runId, 'a', 'run'))).status).toBe(200);
    expect((await call<ApiError>('GET', `${routes.review(runId)}?base=x`)).status).toBe(400);
    expect((await call<ApiError>('GET', `${routes.prReview(runId, 'a')}?base=x`)).status).toBe(400);
    expect((await call<ApiError>('GET', routes.review(runId, 'parent'))).status).toBe(422);
    expect((await call<ApiError>('GET', routes.prReview(runId, 'a', 'parent'))).status).toBe(422);
  });

  it('runs the Review Buddy of a PR: greeting and replies on the stream, fix cards, fix edits, stored under .limnos/reviews', async () => {
    const runId = await startDemo();
    await settle(runId);
    buddyAgent.then(says('Hi, this PR is empty.'), async (_turn, sink, tools) => {
      sink.text('One fix: ');
      await tools.proposeFix({ file: 'README.md', problem: 'No docs', fix: 'Write them', priority: 'nice' });
      return { ok: true, sessionId: 's1' };
    });
    const { status, reader } = await SseReader.open(`${base}${routes.buddyEvents(runId, 'a')}`);
    expect(status).toBe(200);
    const frames: BuddyFrame[] = [];
    const until = async (done: (frame: BuddyFrame) => boolean): Promise<void> => {
      for (;;) {
        const frame = await reader.next();
        if (frame === undefined) {
          throw new Error('the stream ended');
        }
        frames.push(frame.data as BuddyFrame);
        if (done(frame.data as BuddyFrame)) {
          return;
        }
      }
    };
    await until(frame => frame.type === 'snapshot');
    expect(frames[0]).toMatchObject({ type: 'snapshot', view: { runId, repo: 'a', status: 'idle', entries: [], fixes: [], done: false } });
    // A base the buddy can't read: 400 for an unknown value, 422 for one this run (no parent) doesn't offer.
    expect((await call<ApiError>('POST', routes.buddyStart(runId, 'a'), { base: 'x' })).status).toBe(400);
    expect((await call<ApiError>('POST', routes.buddyStart(runId, 'a'), { base: 'parent' })).status).toBe(422);
    expect((await call<ApiError>('POST', routes.buddyMessages(runId, 'a'), { text: 'hi', base: 'parent' })).status).toBe(422);
    expect((await call<BuddyView>('POST', routes.buddyStart(runId, 'a'), { base: 'run' })).status).toBe(200);
    await until(frame => frame.type === 'status' && frame.status === 'idle');
    expect(frames.filter(f => f.type === 'delta').map(f => f.type === 'delta' ? f.text : '').join('')).toBe('Hi, this PR is empty.');
    expect(buddyAgent.turns[0]?.prompt).toContain('## The PR: repo a');

    const sent = await call<BuddyView>('POST', routes.buddyMessages(runId, 'a'), { text: 'Anything?', context: { file: 'README.md', comment: 'c1', line: { side: 'n', line: 1 }, junk: 1 } });
    expect(sent.status).toBe(202);
    expect(sent.body.entries.at(-1)).toMatchObject({ kind: 'user', text: 'Anything?', context: { file: 'README.md', comment: 'c1' } });
    expect((sent.body.entries.at(-1) as { context?: object }).context).not.toHaveProperty('line');
    await until(frame => frame.type === 'status' && frame.status === 'idle');
    const proposal = (await call<BuddyView>('GET', routes.buddy(runId, 'a'))).body.entries.find(e => e.kind === 'proposal');
    expect(proposal).toMatchObject({ id: 'p1', state: 'pending' });

    expect((await call<ApiError>('POST', routes.buddyProposal(runId, 'a', 'p1'), { decision: 'maybe' })).status).toBe(400);
    const logged = await call<BuddyView>('POST', routes.buddyProposal(runId, 'a', 'p1'), { decision: 'log' });
    expect(logged.body.fixes).toMatchObject([{ id: 'f1', file: 'README.md', priority: 'nice' }]);
    // Logging the same card again is a no-op: still one fix.
    const again = await call<BuddyView>('POST', routes.buddyProposal(runId, 'a', 'p1'), { decision: 'log' });
    expect(again.status).toBe(200);
    expect(again.body.fixes).toHaveLength(1);
    expect((await call<ApiError>('POST', routes.buddyProposal(runId, 'a', 'p1'), { decision: 'decline' })).status).toBe(409);
    const edited = await call<BuddyView>('PATCH', routes.buddyFix(runId, 'a', 'f1'), { priority: 'must', file: null });
    expect(edited.body.fixes[0]).toMatchObject({ priority: 'must' });
    expect(edited.body.fixes[0]?.file).toBeUndefined();
    expect((await call<ApiError>('PATCH', routes.buddyFix(runId, 'a', 'f1'), { priority: 'urgent' })).status).toBe(400);
    expect((await call<ApiError>('PATCH', routes.buddyFix(runId, 'a', 'f1'), { problem: '' })).status).toBe(400);
    const markdown = await readFile(join(project.root, '.limnos/reviews', runId, 'a', 'fixes.md'), 'utf8');
    expect(markdown).toContain('## Must fix');
    const served = await call<FixesMarkdown>('GET', routes.buddyFixesMd(runId, 'a'));
    expect(served.status).toBe(200);
    expect(served.body.markdown.trim()).toBe(markdown.trim());
    expect(served.body.file).toBe(join(project.root, '.limnos/reviews', runId, 'a', 'fixes.md'));
    expect((await call<ApiError>('GET', routes.buddyFixesMd(runId, 'nope'))).status).toBe(404);
    expect((await call<BuddyView>('DELETE', routes.buddyFix(runId, 'a', 'f1'))).body.fixes).toEqual([]);
    expect((await call<ApiError>('DELETE', routes.buddyFix(runId, 'a', 'f1'))).status).toBe(404);
    const finished = await call<BuddyView>('POST', routes.buddyFinish(runId, 'a'));
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({ done: true });
    expect(finished.body.entries.at(-1)).toMatchObject({ kind: 'done', summary: 'Review finished: no fixes.' });
    expect((await call<ApiError>('POST', routes.buddyFinish(runId, 'nope'))).status).toBe(404);
    const all = await call<RunFixes>('GET', routes.runFixes(runId));
    expect(all.status).toBe(200);
    expect(all.body.prs.map(r => r.repo)).toContain('a');
    expect(all.body.file).toBe(join(project.root, '.limnos/reviews', runId, 'run-fixes.md'));
    expect((await call<ApiError>('GET', routes.runFixes('no-such-run'))).status).toBe(404);
    expect((await call<ApiError>('POST', routes.buddyMessages(runId, 'a'), { text: '  ' })).status).toBe(400);
    expect((await call<ApiError>('GET', routes.buddy(runId, 'nope'))).status).toBe(404);
    expect((await SseReader.open(`${base}${routes.buddyEvents('no-such-run', 'a')}`)).status).toBe(404);
    expect((await fetch(`${base}/api/runs/${runId}/review/%E0%A4%A/buddy/events`)).status).toBe(400);
    expect((await fetch(`${base}/api/runs/${runId}/review/%E0%A4%A/buddy`)).status).toBe(400);
    reader.close();
  });

  it('lists a run\'s steps with their outputs, and a step\'s provenance with the prompt as written; 404 for an unknown node', async () => {
    const runId = await startSteps();
    const list = await call<StepReviewList>('GET', routes.steps(runId));
    expect(list.status).toBe(200);
    expect(list.body.entries).toMatchObject([{ type: 'node', path: 'scope', label: 'scope', kind: 'agent', status: 'succeeded', fixes: 0 }]);
    const node = list.body.entries[0];
    expect(node?.type === 'node' ? node.outputs.map(output => [output.name, output.type]) : []).toEqual([['scope', 'md'], ['slices', 'slices'], ['summary', 'summary']]);
    expect(list.body.progress).toEqual({ viewed: 0, present: 3 });
    const made = await call<StepProvenance>('GET', routes.step(runId, 'scope'));
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ runId, path: 'scope', kind: 'agent', prompt: 'Scope run {{run.id}} please', promptAsWritten: true });
    const output = await call<NodeOutput>('GET', routes.output(runId, 'scope', 'scope'));
    expect(output.body).toMatchObject({ text: '# Scope\nOnly the API.\n', type: 'md', hash: expect.any(String) as unknown });
    expect((await call<ApiError>('GET', routes.step(runId, 'nope'))).status).toBe(404);
    expect((await call<ApiError>('GET', routes.steps('no-such-run'))).status).toBe(404);
  });

  it('answers tooLarge for an output, log and context file over the shown limit, streams each raw, and finds raw files only by what names them', async () => {
    await writeFile(join(project.root, 'pipelines/ui-large.yaml'), LARGE_PIPELINE);
    executor.files.set('dump.md', 'x'.repeat(MAX_SHOWN_BYTES + 1));
    // The gated executor logs the rendered prompt to stdout, so a big note makes a big log too.
    const started = await call<StartedRun>('POST', routes.runs(), { pipeline: 'pipelines/ui-large.yaml', repos: { a: 'a' }, inputs: { note: 'n'.repeat(MAX_SHOWN_BYTES + 1) } });
    expect(started.status).toBe(201);
    const runId = started.body.runId;
    expect((await settle(runId)).run.status).toBe('succeeded');
    const tooLarge = { bytes: expect.any(Number) as unknown, limit: MAX_SHOWN_BYTES };

    const output = await call<NodeOutput>('GET', routes.output(runId, 'dump', 'dump'));
    expect(output.status).toBe(200);
    expect(output.body).toEqual({ name: 'dump', type: 'md', tooLarge: { bytes: MAX_SHOWN_BYTES + 1, limit: MAX_SHOWN_BYTES } });
    const log = await call<NodeLog>('GET', routes.logs(runId, 'dump', 'stdout'));
    expect(log.body).toMatchObject({ stream: 'stdout', text: null, tooLarge });
    const context = await call<NodeContextEntry[]>('GET', routes.context(runId, 'dump'));
    const index = context.body.findIndex(entry => entry.path.endsWith('input-note.txt'));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(context.body[index]).toMatchObject({ tooLarge });
    expect(context.body[index]?.text).toBeUndefined();

    for (const file of [{ kind: 'output', name: 'dump' }, { kind: 'log', stream: 'stdout' }, { kind: 'context', index }] as const) {
      const response = await fetch(`${base}${routes.raw(runId, 'dump', file)}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(MAX_SHOWN_BYTES);
    }

    // Never a path from the URL: an encoded `..%2F`, an unknown output and a context index past the end.
    for (const file of [{ kind: 'output', name: '../run.json' }, { kind: 'output', name: 'nope' }, { kind: 'context', index: 99 }] as const) {
      expect([400, 404]).toContain((await fetch(`${base}${routes.raw(runId, 'dump', file)}`)).status);
    }
  });

  it('keeps a step\'s output review: line comments, edits, removal, the overall comment and viewed marks; 400 for what it refuses, 404 for an unknown node', async () => {
    const runId = await startSteps();
    const added = await call<OutputReview>('POST', routes.stepComments(runId, 'scope'), { output: 'scope', line: 2, text: 'Why only the API?' });
    expect(added.status).toBe(200);
    expect(added.body.comments).toMatchObject([{ output: 'scope', line: 2, text: 'Why only the API?' }]);
    const id = added.body.comments[0]?.id ?? '';
    const edited = await call<OutputReview>('PATCH', routes.stepComment(runId, 'scope', id), { text: 'And the UI?' });
    expect(edited.body.comments).toMatchObject([{ id, text: 'And the UI?' }]);
    const overall = await call<OutputReview>('PUT', routes.stepOverall(runId, 'scope'), { text: 'Too narrow' });
    expect(overall.body.overall).toBe('Too narrow');
    const viewed = await call<OutputReview>('PUT', routes.stepViewed(runId, 'scope'), { output: 'scope', viewed: true });
    expect(viewed.body.viewed).toEqual(['scope']);
    expect((await call<StepReviewList>('GET', routes.steps(runId))).body.progress).toEqual({ viewed: 1, present: 3 });
    expect((await call<OutputReview>('GET', routes.stepReview(runId, 'scope'))).body).toMatchObject({ path: 'scope', overall: 'Too narrow', viewed: ['scope'], comments: [{ id }] });
    expect((await call<OutputReview>('DELETE', routes.stepComment(runId, 'scope', id))).body.comments).toEqual([]);
    expect((await call<OutputReview>('PUT', routes.stepViewed(runId, 'scope'), { output: 'scope', viewed: false })).body.viewed).toEqual([]);

    // A slices output takes no line comments; a line past the end is refused; bad bodies are 400 too.
    expect((await call<ApiError>('POST', routes.stepComments(runId, 'scope'), { output: 'slices', line: 1, text: 'x' })).status).toBe(400);
    expect((await call<ApiError>('POST', routes.stepComments(runId, 'scope'), { output: 'scope', line: 99, text: 'x' })).status).toBe(400);
    expect((await call<ApiError>('POST', routes.stepComments(runId, 'scope'), { output: 'scope', line: 1.5, text: 'x' })).status).toBe(400);
    expect((await call<ApiError>('PUT', routes.stepViewed(runId, 'scope'), { output: 'scope', viewed: 'yes' })).status).toBe(400);
    expect((await call<ApiError>('GET', routes.stepReview(runId, 'nope'))).status).toBe(404);
    expect((await call<ApiError>('POST', routes.stepComments(runId, 'nope'), { output: 'scope', line: 1, text: 'x' })).status).toBe(404);
    expect((await call<ApiError>('PUT', routes.stepOverall(runId, 'nope'), { text: 'x' })).status).toBe(404);
  });

  it('runs a step\'s Review Buddy over HTTP: greeting, a message about an output line, and comments from another tab on its stream', async () => {
    const runId = await startSteps();
    const key = '~steps/scope';
    buddyAgent.then(says('Hi, this step scoped the API.'), says('Line 2 says so.'));
    const { status, reader } = await SseReader.open(`${base}${routes.buddyEvents(runId, key)}`);
    expect(status).toBe(200);
    const until = async (done: (frame: BuddyFrame) => boolean): Promise<BuddyFrame> => {
      for (;;) {
        const frame = await reader.next();
        if (frame === undefined) {
          throw new Error('the stream ended');
        }
        if (done(frame.data as BuddyFrame)) {
          return frame.data as BuddyFrame;
        }
      }
    };
    expect(await until(frame => frame.type === 'snapshot')).toMatchObject({ view: { runId, subject: { kind: 'step', path: 'scope', label: 'scope' }, entries: [] } });
    expect((await call<BuddyView>('POST', routes.buddyStart(runId, key))).status).toBe(200);
    await until(frame => frame.type === 'status' && frame.status === 'idle');
    expect(buddyAgent.turns[0]?.prompt).toContain('Only the API.');

    const sent = await call<BuddyView>('POST', routes.buddyMessages(runId, key), { text: 'Why?', context: { output: 'scope', line: 2, file: 'README.md' } });
    expect(sent.status).toBe(202);
    expect(sent.body.entries.at(-1)).toMatchObject({ kind: 'user', text: 'Why?', context: { output: 'scope', line: 2 } });
    expect((sent.body.entries.at(-1) as { context?: object }).context).not.toHaveProperty('file');
    await until(frame => frame.type === 'status' && frame.status === 'idle');
    expect((await call<BuddyView>('GET', routes.buddy(runId, key))).body.entries.at(-1)).toMatchObject({ kind: 'buddy', text: 'Line 2 says so.' });

    // A comment made elsewhere (another tab) reaches the open stream with the whole output review.
    await call<OutputReview>('POST', routes.stepComments(runId, 'scope'), { output: 'scope', line: 1, text: 'Title?' });
    const comments = await until(frame => frame.type === 'comments');
    expect(comments).toMatchObject({ type: 'comments', count: 1, review: { path: 'scope', comments: [{ line: 1, text: 'Title?' }] } });
    expect((await call<ApiError>('GET', routes.buddy(runId, '~steps/nope'))).status).toBe(404);
    expect((await SseReader.open(`${base}${routes.buddyEvents(runId, '~steps/nope')}`)).status).toBe(404);
    reader.close();
  });

  it('follows a step\'s buddy as a stream topic keyed by its subject key, next to a PR\'s', async () => {
    const runId = await startSteps();
    buddyAgent.then(says('Hi.'));
    const topics: StreamTopic[] = [{ kind: 'buddy', runId, pr: '~steps/scope' }, { kind: 'buddy', runId, pr: 'a' }, { kind: 'buddy', runId, pr: '~steps/nope' }];
    const { reader } = await SseReader.open(`${base}${routes.stream(topics)}`);
    const frames: StreamFrame[] = [];
    while (!frames.some(frame => frame.type === 'frame' && frame.topic === `buddy:${runId}:~steps/scope` && frame.event === 'snapshot')
      || !frames.some(frame => frame.type === 'frame' && frame.topic === `buddy:${runId}:a` && frame.event === 'snapshot')
      || !frames.some(frame => frame.type === 'closed' && frame.missing)) {
      const frame = await reader.next();
      expect(frame).toBeDefined();
      frames.push(frame?.data as StreamFrame);
    }
    const step = frames.find(frame => frame.type === 'frame' && frame.topic === `buddy:${runId}:~steps/scope`);
    expect(step).toMatchObject({ event: 'snapshot', data: { type: 'snapshot', view: { subject: { kind: 'step', path: 'scope' } } } });
    expect(frames.find(frame => frame.type === 'closed')).toEqual({ type: 'closed', topic: `buddy:${runId}:~steps/nope`, missing: true });
    await call<OutputReview>('PUT', routes.stepOverall(runId, 'scope'), { text: 'Fine' });
    for (;;) {
      const frame = (await reader.next())?.data as StreamFrame | undefined;
      expect(frame).toBeDefined();
      if (frame?.type === 'frame' && frame.event === 'comments') {
        expect(frame).toMatchObject({ topic: `buddy:${runId}:~steps/scope`, data: { count: 0, review: { overall: 'Fine' } } });
        break;
      }
    }
    reader.close();
  });

  it('cancels the runs it owns when it closes', async () => {
    executor.close();
    const runId = await startDemo();
    await waitFor(async () => (await call<RunView>('GET', routes.run(runId))).body.nodes.some(node => node.path === 'wait' && node.status === 'running'));
    await server.close();
    const details = await createEngine(config).getRun(runId);
    expect(details?.run).toMatchObject({ status: 'failed', error: 'the run was cancelled' });
  });
});

async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await condition()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out');
}

