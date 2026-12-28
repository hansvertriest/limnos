#!/usr/bin/env node
// Browser check of the Limnos UI. Run with `npm run check` after `npm run build`.
//
// 1. Sets up a throwaway project in a temp dir: a git repo `app`, a small pipeline whose steps are
//    command steps plus one slicer. Only agent steps may write a `slices` output, so the slicer is an
//    agent step run by a stub executor that writes `slices.json` and a few transcript lines: no
//    Agent SDK, no cost. The project also gets an invalid pipeline for the Validate screen.
// 2. Makes one finished run and one rerun through the engine's public API (packages/engine/dist).
// 3. Starts `limnos ui --no-open --port <free>` against the project.
// 4. Opens every screen with Playwright at desktop (1440×900) and phone (390×844), in dark and
//    light, and saves screenshots to check-output/. Prints the console errors, page errors and
//    failed requests per screen, and exits 1 if there were any.
//
// 5. The review flow: the review of a NestJS repo (dyffle) and a plain one, a symbol, Checks, the
//    Review Buddy (a scripted stub agent, no cost) with a fix card, its Fixes tab, and Rerun with
//    fixes with Patch picked. The UI server runs in this process so the stubs can be injected.
//
// Options: --keep (leave the temp project and print its path), --only <screen> (one screen),
// --url <ui url> --run <id> [--repo <repo>] [--plain <repo>]: shoot only the review flow of run <id>
// on a `limnos ui` that is already running (a real buddy session: it costs, and is slow).
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'check-output');
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const only = option('--only');
// Against a running `limnos ui` (a real buddy, real speech): only the review flow of one run.
const remote = option('--url') !== undefined ? { url: option('--url').replace(/\/?$/, '/'), run: option('--run'), repo: option('--repo') ?? 'app', plain: option('--plain') } : undefined;

const PIPELINE = `name: check-demo
description: Command steps and a stubbed slicer, for the browser check.
inputs:
  brief: { type: text, default: "A small auth feature" }
  app:   { type: git, base: main }
  notes: { type: git, base: main }
steps:
  - id: scope
    kind: command
    cwd: output
    git: { commit: none }
    run: |
      printf '# Scope\\n\\nBrief: %s\\n\\n- an auth API\\n- a login screen\\n- a session store\\n' {{inputs.brief}} > scope.md
      echo "wrote the scope"
    outputs:
      - { name: scope, file: scope.md, type: md }

  - id: slice
    kind: agent
    prompt: Slice the scope into stackable parts.
    git: { commit: none }
    context:
      - { step: scope, output: scope }
    outputs:
      - { name: slices, file: slices.json, type: slices }

  - id: build
    foreach:
      slices: { step: slice, output: slices }
    steps:
      - id: implement
        kind: command
        cwd: app
        run: |
          mkdir -p src/{{slice.id}}
          printf "import { Injectable } from '@nestjs/common';\\n\\n// slice %s: %s\\n@Injectable()\\nexport class Slice%sService {\\n  public handle(input: string): string {\\n    return input.trim();\\n  }\\n}\\n" {{slice.index}} {{slice.title}} {{slice.index}} > src/{{slice.id}}/{{slice.id}}.service.ts
          printf "export const SLICE_%s = '%s';\\n" {{slice.index}} {{slice.id}} >> src/app.service.ts
          echo implemented {{slice.id}} on {{slice.branch}}
      - id: verify
        kind: command
        cwd: app
        git: { commit: none }
        run: |
          test -f src/{{slice.id}}/{{slice.id}}.service.ts && echo ok: the service exists
          echo "a warning on stderr" >&2

  - id: notes
    kind: command
    cwd: notes
    run: |
      printf '# Notes\\n\\nThe auth feature is built in three slices.\\n' > NOTES.md

  - id: report
    kind: command
    cwd: output
    git: { commit: none }
    run: |
      printf '# Report\\n\\nAll slices built.\\n' > report.md
    outputs:
      - { name: report, file: report.md, type: md }
`;

const BROKEN = `name: Broken_Pipeline
inputs:
  app: { type: git, base: main }
steps:
  - id: first
    kind: command
    run: echo {{inputs.missing}}
  - id: second
    kind: agent
    prompt: Read the first step.
    context:
      - { step: nowhere, output: scope }
`;

const SLICES = {
  slices: [
    { id: 'auth-api', title: 'Auth API', description: 'Login and logout **endpoints**.', acceptance: ['POST /login returns a session'] },
    { id: 'session-store', title: 'Session store', description: 'Keep sessions in memory.', dependsOn: ['auth-api'] },
    { id: 'login-screen', title: 'Login screen', description: 'A form that calls the API.', dependsOn: ['auth-api'] },
  ],
};

/** Stub agent executor: writes the declared outputs, emits a short transcript, costs nothing. */
const stubAgent = {
  async execute(invocation, sink) {
    sink.message('assistant', 'I will read the scope and cut it into three stackable slices.');
    sink.message('tool', `Read ${invocation.context[0]?.path ?? 'scope.md'}`);
    sink.message('tool', `Write ${join(invocation.outputDir, 'slices.json')}`);
    for (const file of invocation.outputs) {
      await writeFile(join(invocation.outputDir, file), file.endsWith('.json') ? JSON.stringify(SLICES, null, 2) : `# ${file}\n`);
    }
    const finalMessage = 'Three slices: **auth-api**, then session-store and login-screen on top of it.';
    sink.message('assistant', finalMessage);
    return { ok: true, finalMessage, costUsd: 0.0123, tokens: { input: 1200, output: 340 }, turns: 3, durationMs: 1500 };
  },
};

function git(cwd, ...gitArgs) {
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  execFileSync('git', gitArgs, { cwd, env, stdio: 'pipe' });
}

async function setUpProject() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'limnos-check-')));
  await mkdir(join(root, 'pipelines'));
  await writeFile(join(root, 'pipelines/check-demo.yaml'), PIPELINE);
  await writeFile(join(root, 'pipelines/broken.yaml'), BROKEN);
  // `app` looks like a NestJS project, so its review runs dyffle; `notes` is plain, for the fallback.
  await makeRepo(join(root, 'app'), APP_FILES);
  await makeRepo(join(root, 'notes'), { 'README.md': '# notes\n' });
  return root;
}

const APP_FILES = {
  'README.md': '# app\n',
  'package.json': JSON.stringify({ name: 'app', private: true, dependencies: { '@nestjs/common': '^11.0.0', '@nestjs/core': '^11.0.0' } }, null, 2) + '\n',
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'commonjs', experimentalDecorators: true, emitDecoratorMetadata: true, strict: true } }, null, 2) + '\n',
  'src/app.service.ts': "import { Injectable } from '@nestjs/common';\n\n@Injectable()\nexport class AppService {\n  public hello(): string {\n    return 'hello';\n  }\n}\n",
  'src/app.module.ts': "import { Module } from '@nestjs/common';\nimport { AppService } from './app.service';\n\n@Module({ providers: [AppService] })\nexport class AppModule {}\n",
};

async function makeRepo(repo, files) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  git(repo, 'init', '--quiet', '--initial-branch=main');
  git(repo, 'config', 'user.name', 'Check');
  git(repo, 'config', 'user.email', 'check@example.com');
  git(repo, 'add', '--all');
  git(repo, 'commit', '--quiet', '-m', 'initial');
}

async function makeRuns(root) {
  const { createEngine, stepPathCodec } = await import(join(ROOT, 'packages/engine/dist/index.js'));
  const engine = createEngine({ projectRoot: root, runsDir: join(root, 'runs'), overrides: { executors: { agent: stubAgent } } });
  const finish = async (started, what) => {
    if (!started.ok) {
      throw new Error(`${what}: ${started.errors.map(e => `${e.code} ${e.message}`).join('; ')}`);
    }
    const run = await started.handle.done;
    if (run.status !== 'succeeded') {
      throw new Error(`${what} ended ${run.status}; see ${join(root, 'runs', run.id, 'run.log')}`);
    }
    return run;
  };
  const parent = await finish(await engine.startRun({ pipeline: 'pipelines/check-demo.yaml', repos: { app: join(root, 'app'), notes: join(root, 'notes') } }), 'the first run');
  // Run ids have minute resolution plus a random suffix, so two runs in one minute are fine.
  const rerun = await finish(await engine.rerun({
    parent: parent.id,
    from: stepPathCodec.parse('build:session-store').value,
    snapshot: true,
    extraContext: { texts: ['Sessions must be revocable per device.'] },
  }), 'the rerun');
  return { parent: parent.id, rerun: rerun.id };
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

/**
 * The fixes the stub buddy proposes, per repo, one per turn and in this order: a repeat of a fix in
 * the list is refused ("already fix #N"), so every turn proposes the next one that is not.
 */
const STUB_FIXES = {
  // Each pass over the screens (desktop and phone, dark and light) logs one or two of these.
  app: [
    ['An empty or blank input passes through as an empty string.', 'Throw a BadRequestException when the trimmed input is empty.', 'must'],
    ['`handle` accepts input of any length.', 'Reject input longer than 1 kB.', 'nice'],
  ].flatMap(([problem, fix, priority]) => [1, 2, 3].map(n => ({
    file: `src/${SLICES.slices[n - 1].id}/${SLICES.slices[n - 1].id}.service.ts`,
    symbol: `Slice${n}Service.handle`,
    line: 6,
    problem,
    fix,
    priority,
  }))).concat([{ file: 'src/app.service.ts', problem: 'The SLICE_* constants are appended one per slice, with no list of them.', fix: 'Export one SLICES array next to the constants.', priority: 'nice' }]),
  notes: [{ file: 'NOTES.md', line: 3, problem: 'The notes name no slices.', fix: 'List the three slices by id.', priority: 'nice' }],
};

/**
 * Stub Review Buddy: a scripted agent, so the check costs nothing. The first turn greets; "done"
 * finishes the review; any other message gets a short answer and one proposed fix.
 */
const stubBuddy = {
  async run(turn, sink) {
    const say = async text => {
      for (const word of text.split(/(?<= )/)) {
        sink.text(word);
        await new Promise(done => setTimeout(done, 5));
      }
    };
    const repo = existsSync(join(turn.cwd, 'NOTES.md')) ? 'notes' : 'app';
    if (turn.sessionId === undefined) {
      await say(repo === 'app'
        ? 'This PR adds **three slice services** under `src/` and a constant per slice in `app.service.ts`. Start with `Slice1Service`, the others follow its shape.'
        : 'This PR adds `NOTES.md`: one line on how the feature was built.');
    } else if (/\bdone\b/i.test(turn.prompt)) {
      sink.toolUse('finish_review');
      await turn.tools.finishReview('The services are small and alike. One fix: trim input once, at the edge.');
    } else {
      sink.toolUse('Read');
      await say('`handle` trims its input, but nothing checks for an empty string. I propose a fix.');
      for (const draft of STUB_FIXES[repo]) {
        sink.toolUse('propose_fix');
        if ((await turn.tools.proposeFix(draft)).startsWith('Proposed')) {
          break;
        }
      }
    }
    return { ok: true, sessionId: 'check-session' };
  },
};

/** Stub speech, so the voice controls show: hears one fixed sentence, speaks a silent WAV. */
const SILENT_WAV = (() => {
  const samples = 1600;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16000, 24);
  buffer.writeUInt32LE(32000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  return new Uint8Array(buffer);
})();
const stubTranscriber = { available: async () => true, transcribe: async () => 'What does handle do?' };
const stubSynthesizer = { available: async () => true, speak: async () => ({ audio: SILENT_WAV, contentType: 'audio/wav' }) };

/** The UI server in this process, with the stub buddy and speech (the CLI's `limnos ui` starts the same server). */
async function startUi(root) {
  const { startUiServer } = await import(join(ROOT, 'packages/ui/dist/index.js'));
  const server = await startUiServer({
    config: { projectRoot: root, runsDir: join(root, 'runs') },
    port: await freePort(),
    open: false,
    buddyAgent: stubBuddy,
    transcriber: stubTranscriber,
    synthesizer: stubSynthesizer,
  });
  return { url: server.url.replace(/\/?$/, '/'), stop: () => server.close() };
}

/** The screens to shoot: a name, a hash route and an optional action before the screenshot. */
function screens(runs) {
  const run = `#/run/${runs.rerun}`;
  const slice = 'build/01-auth-api/implement';
  return [
    { name: 'runs', hash: '#/runs' },
    { name: 'run-outputs', hash: `${run}?node=slice&tab=out` },
    { name: 'run-transcript', hash: `${run}?node=slice&tab=tx` },
    { name: 'run-logs', hash: `#/run/${runs.parent}?node=${encodeURIComponent('build/02-session-store/verify')}&tab=logs` },
    { name: 'run-commits', hash: `${run}?node=${encodeURIComponent(slice)}&tab=commits` },
    { name: 'run-branches', hash: `${run}?node=build&tab=br` },
    { name: 'run-slices', hash: `${run}?node=build&tab=sl` },
    { name: 'new-run', hash: '#/new?pipeline=pipelines%2Fcheck-demo.yaml' },
    {
      name: 'validate',
      hash: '#/validate?path=pipelines%2Fbroken.yaml',
      expect: [{ method: 'POST', path: '/api/validate', status: 422 }],
    },
    {
      name: 'rerun-patch',
      hash: `#/run/${runs.parent}/rerun?from=build%3A02&mode=patch`,
      act: async page => {
        await page.locator('textarea').first().fill('Sessions must be revocable per device.');
        await page.waitForResponse(r => r.url().includes('/rerun/preview') && r.status() === 200, { timeout: 10000 });
      },
    },
    ...reviewScreens(runs.parent),
  ];
}

/**
 * The review flow of one run: the review screen of its NestJS PR (dyffle) and of its plain PR, a
 * symbol, the Checks tab, the buddy with a fix card, the Fixes tab, and the fix-rerun panel with
 * Patch picked. The buddy screens build on each other through the server's state, but each act
 * gets there on its own, so `--only` works for any of them. Against a real buddy (`--url`) the
 * waits are long and the fix card depends on what the agent does.
 */
function reviewScreens(runId, repo = 'app', plainRepo = 'notes') {
  const review = `#/run/${runId}/review`;
  const screensOf = [
    { name: 'review', hash: `${review}?repo=${repo}`, act: reviewReady },
    { name: 'buddy-layout', hash: `${review}?repo=${repo}`, grow: false, act: async page => {
      await reviewReady(page);
      await buddyLayout(page);
    } },
    {
      name: 'review-symbol',
      hash: `${review}?repo=${repo}`,
      act: async page => {
        await reviewReady(page);
        await collapseBuddy(page);
        await page.locator('a.rvs').first().click();
        await page.waitForSelector('.rvnav', { timeout: 10000 });
      },
    },
    {
      name: 'review-checks',
      hash: `${review}?repo=${repo}`,
      act: async page => {
        await reviewReady(page);
        await collapseBuddy(page);
        await page.getByRole('button', { name: /^Checks/ }).click();
      },
    },
    { name: 'buddy-card', hash: `${review}?repo=${repo}`, grow: false, act: async page => {
      await reviewReady(page);
      await ensureCard(page);
    } },
    { name: 'buddy-fixes', hash: `${review}?repo=${repo}`, grow: false, act: async page => {
      await reviewReady(page);
      await ensureLogged(page);
      await page.locator('.bdt button', { hasText: 'Fixes' }).click();
    } },
    { name: 'fix-rerun', hash: `${review}?repo=${repo}`, grow: false, act: async page => {
      await reviewReady(page);
      if (plainRepo !== undefined) {
        await ensureFixIn(page, runId, plainRepo);
      }
      await ensureDone(page);
      await page.locator('button[data-review-done]').click();
      await page.waitForSelector('.frp', { timeout: 10000 });
      const preview = page.waitForResponse(r => r.url().includes('/rerun/preview') && r.status() === 200, { timeout: 30000 });
      await page.locator('.frp button.mode', { hasText: 'Patch' }).click();
      await preview;
      if (plainRepo !== undefined) {
        await fixesOfAllRepos(page, [repo, plainRepo]);
      }
    } },
  ];
  if (plainRepo !== undefined) {
    screensOf.splice(3, 0, { name: 'review-plain', hash: `${review}?repo=${plainRepo}`, act: reviewReady });
  }
  return screensOf;
}

const WAIT = remote ? 240000 : 30000;

/** The review is loaded and dyffle is done indexing; the buddy has greeted. */
async function reviewReady(page) {
  await page.waitForSelector('.prts', { timeout: WAIT });
  await page.waitForFunction(() => document.querySelector('.ixb') === null, undefined, { timeout: WAIT }); // eslint-disable-line no-undef -- runs in the browser
  await page.waitForSelector('.bdo .bdm.b, .bdp', { timeout: WAIT });
}

async function collapseBuddy(page) {
  const collapse = page.locator('.bdo button[aria-label="Collapse the buddy"]');
  if (await collapse.count() > 0) {
    await collapse.click();
  }
}

async function openBuddy(page) {
  if (await page.locator('.bdo').count() === 0) {
    await page.locator('.bdp').click();
  }
  await page.locator('.bdt button', { hasText: 'Chat' }).click();
}

async function idle(page) {
  await page.waitForFunction(() => !/thinking|answering/.test(document.querySelector('.bdo .bdh .kd')?.textContent ?? ''), undefined, { timeout: WAIT }); // eslint-disable-line no-undef -- runs in the browser
}

/** A fix card is waiting for an answer. */
async function ensureCard(page) {
  await openBuddy(page);
  await idle(page);
  if (await page.locator('.bdc.pending').count() > 0) {
    return;
  }
  await page.locator('.bdi textarea').fill('What does Slice1Service.handle do with an empty input? If that is a problem, propose one fix with propose_fix.');
  await page.locator('.bdi textarea').press('Enter');
  await page.waitForSelector('.bdc.pending', { timeout: WAIT });
  await idle(page);
}

/** At least one fix is logged. */
async function ensureLogged(page) {
  await openBuddy(page);
  if (await page.locator('.bdc.logged').count() > 0 && await page.locator('.bdc.pending').count() === 0) {
    return;
  }
  await ensureCard(page);
  await page.locator('.bdc.pending button', { hasText: 'Log fix' }).last().click();
  await page.waitForSelector('.bdc.logged', { timeout: 10000 });
}

/** The review is finished with at least one fix. */
async function ensureDone(page) {
  if (await page.locator('button[data-review-done="true"]').count() > 0 && !/Rerun with fixes/.test(await page.locator('button[data-review-done]').textContent())) {
    return;
  }
  await ensureLogged(page);
  await idle(page);
  await page.locator('.bdt button', { hasText: 'Fixes' }).click();
  const finish = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/buddy/finish'), { timeout: 10000 });
  await page.locator('.bdfin button', { hasText: 'Finish review' }).click();
  await finish.catch(() => {
    throw new Error('Finish review sent no POST …/buddy/finish');
  });
  await page.waitForSelector('button[data-review-done="true"]', { timeout: WAIT });
}

/**
 * The overlay's defaults: below 1280px it starts as the "Buddy" pill and opens on tap; from 1280px
 * it opens with the review, and the pane gets a right gutter so the overlay covers neither the
 * commits' "made by" column nor the diffs.
 */
async function buddyLayout(page) {
  const width = page.viewportSize().width;
  if (width < 1280) {
    if (await page.locator('.bdo').count() > 0 || await page.locator('.bdp').count() === 0) {
      throw new Error(`at ${width}px the buddy should start as the pill`);
    }
    await page.locator('.bdp').click();
    await page.waitForSelector('.bdo', { timeout: 5000 });
    return;
  }
  await page.waitForSelector('.bdo', { timeout: 5000 }).catch(() => {
    throw new Error(`at ${width}px the buddy should open with the review`);
  });
  if (await page.locator('.rvx.bdg').count() === 0) {
    throw new Error('the open buddy gives the review pane no gutter (.rvx.bdg)');
  }
  /* eslint-disable no-undef -- runs in the browser */
  const covered = await page.evaluate(() => {
    const overlay = document.querySelector('.bdo').getBoundingClientRect();
    // The overview's commit rows (with their "made by" column) and its header.
    const boxes = [...document.querySelectorAll('.rvx .rvp .rvcm, .rvx .rvp .tsh')].map(el => el.getBoundingClientRect()).filter(box => box.width > 0);
    return boxes.length === 0 ? null : boxes
      .filter(box => box.right > overlay.left + 1 && box.bottom > overlay.top && box.top < overlay.bottom)
      .map(box => `${Math.round(box.left)}–${Math.round(box.right)}`);
  });
  /* eslint-enable no-undef */
  if (covered === null) {
    throw new Error('the review overview shows no commit rows to check the overlay against');
  }
  if (covered.length > 0) {
    throw new Error(`the overlay covers review content at x ${covered.join(', ')}`);
  }
}

/** The PR `repo` has at least one logged fix, made through the API (its own buddy, no screen). */
async function ensureFixIn(page, runId, repo) {
  const error = await page.evaluate(async ({ runId, repo, wait }) => {
    const base = `/api/runs/${encodeURIComponent(runId)}/review/${encodeURIComponent(repo)}/buddy`;
    const call = async (method, path, body) => {
      const response = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return response.ok ? response.json() : Promise.reject(new Error(`${method} ${path}: HTTP ${response.status}`));
    };
    const settle = async () => {
      const until = Date.now() + wait;
      for (;;) {
        const view = await call('GET', '');
        if (view.status !== 'thinking' && view.status !== 'streaming') {
          return view;
        }
        if (Date.now() > until) {
          throw new Error(`the ${repo} buddy stays ${view.status}`);
        }
        await new Promise(done => setTimeout(done, 200));
      }
    };
    try {
      let view = await call('GET', '');
      if (view.fixes.length > 0) {
        return undefined;
      }
      await call('POST', '/start');
      await settle();
      await call('POST', '/messages', { text: 'Is anything missing from the notes? Propose one fix with propose_fix.' });
      view = await settle();
      const card = view.entries.find(entry => entry.kind === 'proposal' && entry.state === 'pending');
      if (card === undefined) {
        return `the ${repo} buddy proposed no fix: ${JSON.stringify(view).slice(0, 600)}`;
      }
      await call('POST', `/proposals/${encodeURIComponent(card.id)}`, { decision: 'log' });
      await call('POST', '/finish');
      return undefined;
    } catch (failure) {
      return failure.message;
    }
  }, { runId, repo, wait: WAIT });
  if (error !== undefined) {
    throw new Error(error);
  }
}

/** The fix-rerun panel carries the fixes of every repo: in its strip and in the extra context. */
async function fixesOfAllRepos(page, repos) {
  const strip = await page.locator('.frp [data-fix-repos]').textContent({ timeout: 5000 }).catch(() => '');
  const note = await page.locator('.frp textarea').inputValue();
  const missing = repos.filter(r => !new RegExp(`\\b${r}\\b`).test(strip) || !note.includes(r));
  if (missing.length > 0) {
    throw new Error(`the rerun panel lacks the fixes of ${missing.join(', ')}`);
  }
}

/**
 * Makes the viewport tall enough that no inner pane scrolls, so a full-page screenshot holds all the
 * content: on desktop `main` and the panes scroll inside a fixed-height body, which `fullPage` alone
 * does not capture. Panes sized as a share of the viewport grow with it, so this repeats until the
 * largest hidden overflow is gone (or the page reaches 8000px).
 */
async function growToContent(page, viewport) {
  // A sticky top bar would otherwise be drawn wherever an action scrolled the page to.
  // eslint-disable-next-line no-undef -- runs in the browser
  await page.evaluate(() => window.scrollTo(0, 0));
  let height = viewport.height;
  for (let round = 0; round < 8; round++) {
    /* eslint-disable no-undef -- runs in the browser */
    const hidden = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('#lm *')]
      .filter(el => /auto|scroll/.test(getComputedStyle(el).overflowY))
      .map(el => el.scrollHeight - el.clientHeight)));
    /* eslint-enable no-undef */
    if (hidden <= 1 || height >= 8000) {
      return;
    }
    height = Math.min(8000, height + hidden);
    await page.setViewportSize({ width: viewport.width, height });
    await page.waitForTimeout(150);
  }
}

const VIEWPORTS = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
];
const THEMES = [{ name: 'dark', stored: 'basalt' }, { name: 'light', stored: 'ash' }];

async function shoot(url, list) {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch();
  const problems = [];
  try {
    for (const vp of VIEWPORTS) {
      // A real buddy is slow and costs: one theme is enough.
      for (const theme of remote !== undefined ? THEMES.slice(0, 1) : THEMES) {
        const context = await browser.newContext({ ...vp, name: undefined, colorScheme: theme.name });
        await context.addInitScript(stored => localStorage.setItem('limnos.theme', stored), theme.stored);
        for (const screen of list.filter(s => only === undefined || s.name === only)) {
          const label = `${screen.name}-${vp.name}-${theme.name}`;
          const found = [];
          const page = await context.newPage();
          // A response the screen expects (the 422 of an invalid pipeline) is no problem, and
          // neither is the "Failed to load resource" line the browser logs for it.
          const expected = (method, address, status) => (screen.expect ?? []).some(e => e.method === method && new URL(address).pathname === e.path && e.status === status);
          const expectedUrls = new Set();
          page.on('response', response => {
            const request = response.request();
            if (response.status() < 400) {
              return;
            }
            if (expected(request.method(), response.url(), response.status())) {
              expectedUrls.add(response.url());
            } else {
              found.push(`HTTP ${response.status()}: ${request.method()} ${response.url()}`);
            }
          });
          page.on('console', msg => {
            if (msg.type() === 'error' && !(msg.text().startsWith('Failed to load resource') && expectedUrls.has(msg.location().url))) {
              found.push(`console: ${msg.text()}`);
            }
          });
          page.on('pageerror', error => found.push(`page error: ${error.message}`));
          page.on('requestfailed', request => {
            const reason = request.failure()?.errorText ?? '';
            // An open event stream is aborted when the page closes; that is not a failure.
            if (!(reason.includes('ERR_ABORTED') && request.url().includes('/events'))) {
              found.push(`request failed: ${request.method()} ${request.url()} ${reason}`);
            }
          });
          try {
            await page.goto(url + screen.hash);
            await page.waitForSelector('#lm *', { timeout: 10000 });
            if (screen.ready) {
              await page.waitForSelector(screen.ready, { timeout: 10000 });
            }
            await page.waitForTimeout(900);
            if (screen.act) {
              await screen.act(page);
              await page.waitForTimeout(500);
            }
            // eslint-disable-next-line no-undef -- runs in the browser
            const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
            if (overflow > 1) {
              found.push(`layout: the page is ${overflow}px wider than the viewport`);
            }
          } catch (error) {
            found.push(`check: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
          }
          if (screen.grow !== false) {
            await growToContent(page, vp.viewport).catch(error => found.push(`grow: ${error.message}`));
          }
          await page.screenshot({ path: join(OUT, `${label}.png`), fullPage: true }).catch(error => found.push(`screenshot: ${error.message}`));
          page.removeAllListeners();
          await page.close();
          console.log(`${found.length === 0 ? 'ok  ' : 'FAIL'} ${label}`);
          for (const line of found) {
            console.log(`       ${line}`);
          }
          problems.push(...found.map(line => `${label}: ${line}`));
        }
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  return problems;
}

async function main() {
  if (remote !== undefined) {
    if (remote.run === undefined) {
      throw new Error('--url needs --run <id>');
    }
    const problems = await shoot(remote.url, reviewScreens(remote.run, remote.repo, remote.plain));
    console.log(`\nscreenshots in ${OUT}\n${problems.length} problem(s)`);
    process.exitCode = problems.length > 0 ? 1 : 0;
    return;
  }
  const root = await setUpProject();
  let ui;
  try {
    console.log(`project: ${root}`);
    const runs = await makeRuns(root);
    console.log(`runs: ${runs.parent} (first), ${runs.rerun} (rerun from build:session-store)`);
    ui = await startUi(root);
    console.log(`ui: ${ui.url}`);
    const problems = await shoot(ui.url, screens(runs));
    console.log(`\nscreenshots in ${OUT}`);
    if (problems.length > 0) {
      console.log(`${problems.length} problem(s)`);
      process.exitCode = 1;
    } else {
      console.log('no console errors, page errors, failed requests or overflow');
    }
  } finally {
    await ui?.stop();
    if (keep) {
      console.log(`kept the project in ${root}`);
    } else {
      await rm(root, { recursive: true, force: true });
    }
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
