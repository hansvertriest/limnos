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
// Options: --keep (leave the temp project and print its path), --only <screen> (one screen).
import { execFileSync, spawn } from 'node:child_process';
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
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : undefined;

const PIPELINE = `name: check-demo
description: Command steps and a stubbed slicer, for the browser check.
inputs:
  brief: { type: text, default: "A small auth feature" }
  app:   { type: git, base: main }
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
          mkdir -p src
          printf '// slice %s: %s\\n' {{slice.index}} {{slice.title}} > src/{{slice.id}}.ts
          echo implemented {{slice.id}} on {{slice.branch}}
      - id: verify
        kind: command
        cwd: app
        git: { commit: none }
        run: |
          test -f src/{{slice.id}}.ts && echo ok: src/{{slice.id}}.ts exists
          echo "a warning on stderr" >&2

  - id: report
    kind: command
    cwd: output
    git: { commit: none }
    run: |
      printf '# Report\\n\\nAll slices built.\\n' > report.md
      # A long log, so the run screen is taller than the viewport and has to scroll.
      seq 1 80 | sed 's/^/report line /'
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
  const repo = join(root, 'app');
  await mkdir(repo);
  git(repo, 'init', '--quiet', '--initial-branch=main');
  git(repo, 'config', 'user.name', 'Check');
  git(repo, 'config', 'user.email', 'check@example.com');
  await writeFile(join(repo, 'README.md'), '# app\n');
  git(repo, 'add', '--all');
  git(repo, 'commit', '--quiet', '-m', 'initial');
  return root;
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
  const parent = await finish(await engine.startRun({ pipeline: 'pipelines/check-demo.yaml', repos: { app: join(root, 'app') } }), 'the first run');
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

async function startUi(root) {
  const port = await freePort();
  const child = spawn(process.execPath, [join(ROOT, 'packages/cli/bin/limnos.js'), 'ui', '--no-open', '--port', String(port)], {
    cwd: root,
    env: { ...process.env, INIT_CWD: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const url = await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`limnos ui did not start:\n${output}`)), 15000);
    const read = chunk => {
      output += chunk;
      const match = /Limnos UI on (\S+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        done(match[1].replace(/\/?$/, '/'));
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', code => fail(new Error(`limnos ui exited with ${code}:\n${output}`)));
  });
  return { url, stop: () => new Promise(done => {
    if (child.exitCode !== null) {
      done();
      return;
    }
    child.once('exit', () => done());
    child.kill('SIGINT');
    setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  }) };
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
    {
      // The run screen scrolled to its end, as the viewport shows it: one page scroll, the node tabs
      // stuck under the top bar, and no inner scroll area on the timeline or the node detail.
      name: 'run-scrolled',
      hash: `${run}?node=report&tab=logs`,
      viewportOnly: true,
      act: async page => {
        /* eslint-disable no-undef -- runs in the browser */
        const found = await page.evaluate(() => {
          const scrolls = el => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1;
          const main = document.querySelector('#lm main');
          const scroller = scrolls(main) ? main : document.scrollingElement;
          scroller.scrollTop = scroller.scrollHeight;
          const inner = [...main.querySelectorAll('*')].filter(scrolls).map(el => `${el.tagName.toLowerCase()}.${el.className}`);
          const tabs = document.querySelector('#lm .tabs')?.getBoundingClientRect();
          const top = document.querySelector('#lm .top').getBoundingClientRect();
          return { inner, tabsTop: tabs?.top, barBottom: top.bottom, scrolled: scroller.scrollTop };
        });
        /* eslint-enable no-undef */
        if (found.inner.length > 0) {
          throw new Error(`the run screen has inner scroll areas: ${found.inner.join(', ')}`);
        }
        if (found.scrolled === 0) {
          throw new Error('the run screen did not scroll');
        }
        if (found.tabsTop === undefined || Math.abs(found.tabsTop - found.barBottom) > 1) {
          throw new Error(`the node tabs are not stuck under the top bar (tabs at ${found.tabsTop}px, bar ends at ${found.barBottom}px)`);
        }
      },
    },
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
  ];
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

async function shoot(url, runs) {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch();
  const problems = [];
  try {
    for (const vp of VIEWPORTS) {
      for (const theme of THEMES) {
        const context = await browser.newContext({ ...vp, name: undefined, colorScheme: theme.name });
        await context.addInitScript(stored => localStorage.setItem('limnos.theme', stored), theme.stored);
        for (const screen of screens(runs).filter(s => only === undefined || s.name === only)) {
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
          if (!screen.viewportOnly) {
            await growToContent(page, vp.viewport).catch(error => found.push(`grow: ${error.message}`));
          }
          await page.screenshot({ path: join(OUT, `${label}.png`), fullPage: !screen.viewportOnly }).catch(error => found.push(`screenshot: ${error.message}`));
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
  const root = await setUpProject();
  let ui;
  try {
    console.log(`project: ${root}`);
    const runs = await makeRuns(root);
    console.log(`runs: ${runs.parent} (first), ${runs.rerun} (rerun from build:session-store)`);
    ui = await startUi(root);
    console.log(`ui: ${ui.url}`);
    const problems = await shoot(ui.url, runs);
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
