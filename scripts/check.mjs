#!/usr/bin/env node
// Browser check of the Limnos UI. Run with `npm run check` after `npm run build`.
//
// 1. Sets up a throwaway project in a temp dir: a git repo `app`, a small pipeline whose steps are
//    command steps plus one slicer. Only agent steps may write a `slices` output, so the slicer is an
//    agent step run by a stub executor that writes `slices.json` and a few transcript lines: no
//    Agent SDK, no cost. The project also gets an invalid pipeline for the Validate screen.
// 2. Makes one finished run and three reruns (a reforge, a patch of the last slice and a reforge
//    whose slice list adds a slice, for the review base screens) through the engine's public API (packages/engine/dist),
//    plus a run that fails (a command that exits 1) and one left running (a slow command, cancelled
//    once the screenshots are taken), so home shows Forged, Cracked and In the fire. `app` has a
//    second branch, `feature-x`: the cracked run starts from it, and New run suggests it as a base.
// 3. Starts `limnos ui --no-open --port <free>` against the project, and a second one against a
//    project with no runs, for home's empty state.
// 4. Opens every screen with Playwright at desktop (1440×900) and phone (390×844), in dark and
//    light, and saves screenshots to check-output/. A phone's screens are also held to its other sizes
//    (320, 360 and 430 px, and on its side) and, once built for it, to 44 px tap targets. Prints the
//    console errors, page errors and failed requests per screen, and exits 1 if there were any.
//    Then checks that home installs as an app: the manifest and its icons load, and the service
//    worker registers, controls the page and leaves `/api` to the network (`--only install-pwa`).
//
// 5. The review flow, PR per PR: the stacked NestJS repo `app` (two slices, so two PRs, with dyffle's
//    checks) and the plain repo `notes` (one PR). The PR picker, dyffle's
//    own page in the sandboxed frame (rendered, PR 2 with only its own files, Diff view / Classic
//    map), the Review Buddy (a scripted stub agent, no cost) over it with the count of the user's
//    dyffle comments, a fix card, its Fixes tab and Finish review, and Rerun with fixes with every
//    PR's fixes and Patch picked. The UI server runs in this process so the stubs can be injected.
// 6. The step-output review, on the desktop: the picker's Steps group, an md output with a line comment (kept over
//    a reload, another edited and removed), the Viewed tick and the picker's count, a slices output,
//    How it was made, a step that didn't run (the paused run's `report`), the step's buddy ("About:
//    the whole step") with a logged output fix, an output too large to show with its Open raw link
//    (a run of its own, so it adds no step to the demo pipeline), and Rerun with fixes from the step with a `## Step`
//    section in its note.
//
// 7. The same on a phone, in screens of its own (`phoneReviewScreens`): the overview and its states, a PR
//    in dyffle's page (which starts no buddy, and stays loaded under a sheet and when the phone turns), a step
//    output with its comments, the Buddy with voice (a tone for a microphone) and without, and Rerun with fixes.
// 8. With --notch, only the MacBook notch page instead (see checkNotch below): every state it
//    reaches, collapsed and expanded, over a dark and a light menu bar, in check-output/notch/.
//
// Options: --keep (leave the temp project and print its path), --only <screen> (one screen, or more with commas),
// --url <ui url> --run <id> [--pr <pr>] [--second <pr>] [--plain <pr>]: shoot only the review flow of run <id>
// on a `limnos ui` that is already running (a real buddy session: it costs, and is slow).
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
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
const remote = option('--url') !== undefined ? { url: option('--url').replace(/\/?$/, '/'), run: option('--run'), pr: option('--pr') ?? 'app:1', second: option('--second') ?? 'app:2', plain: option('--plain') } : undefined;

const PIPELINE = `name: check-demo
description: Command steps and a stubbed slicer, for the browser check.
inputs:
  brief: { type: text, default: "A small auth feature" }
  scope: { type: file }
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
      printf '# Notes\\n\\nThe auth feature is built in two slices.\\n' > NOTES.md

  - id: report
    kind: command
    cwd: output
    git: { commit: none }
    run: |
      # A list-heavy summary, for the md viewer: bold labels with code, code inside bold, nesting, long paths.
      cat > report.md <<'MD'
      # Report

      All slices built.

      ## Changes

      - **Logic removed:** the list of dashboards, the \`EXPORT_DASHBOARD_NOT_AVAILABLE\` error, the \`DashboardsModule\` import and the \`DashboardExportService\` provider
      - **The two \`FactoryNameResolver\` renames:** both callers now pass the resolved name
        - nested: \`resolveFactoryName()\` in the service
        - nested: the controller keeps *its own \`name\` guard*
      - **\`export-granularity\`**
      - Specs: \`packages/engine/src/run/very/deep/folder/structure/that/keeps/going/export-granularity.service.spec.ts\`

      > A quote with \`code\` in it.

      | File | Change |
      | --- | --- |
      | \`a.ts\` | **renamed** |

      \`\`\`ts
      const x = 1;
      \`\`\`
      MD
      # A long log, so the run screen is taller than the viewport and has to scroll.
      seq 1 80 | sed 's/^/report line /'
    outputs:
      - { name: report, file: report.md, type: md }
`;

/** A run that stays on its first step while the check runs, for the pausing screens. */
const SLOW = `name: check-slow
description: One long step, so a pause stays requested while the check looks.
inputs:
  notes: { type: git, base: main }
steps:
  - id: wait
    kind: command
    cwd: output
    git: { commit: none }
    run: sleep 600
  - id: after
    kind: command
    cwd: output
    git: { commit: none }
    run: echo done
`;

/** One step whose md output is just over the shown limit (1 MiB), for the too-large screen. */
const LARGE = `name: check-large
description: A step whose output is too large to show.
inputs:
  notes: { type: git, base: main }
steps:
  - id: dump
    kind: command
    cwd: output
    git: { commit: none }
    run: head -c 1048600 /dev/zero | tr '\\0' x > dump.md
    outputs:
      - { name: dump, file: dump.md, type: md }
`;

/** A run that cracks: its only step fails. */
const CRACK = `name: check-crack
description: A step that fails, for home's Cracked list.
inputs:
  app: { type: git, base: main }
steps:
  - id: temper
    kind: command
    cwd: output
    git: { commit: none }
    run: |
      # Longer than the screen, so its end is not where the step's screen starts.
      seq 1 60 | sed 's/^/quench degree /' >&2
      echo "the blade cracked in the quench" >&2
      exit 1
`;

/** A run that stays in the fire while the screenshots are taken. */
const FIRE = `name: check-fire
description: A slow step, for home's In the fire list.
inputs:
  scope: { type: file }
  app: { type: git, base: main }
steps:
  - id: smelt
    kind: command
    cwd: output
    git: { commit: none }
    run: |
      echo smelting
      sleep 600
`;

/** Many slices, so the run is much taller than a phone and has more steps than its progress bars have gaps for. */
const TALL_SLICES = 25;
const TALL = `name: check-tall
description: A stack of ${TALL_SLICES} slices, for the scroll and the progress bars of a long run.
inputs:
  notes: { type: git, base: main }
steps:
  - id: slice
    kind: agent
    prompt: Cut it into many slices.
    git: { commit: none }
    outputs:
      - { name: slices, file: slices.json, type: slices }
  - id: build
    foreach:
      slices: { step: slice, output: slices }
    steps:
      - { id: implement, kind: command, cwd: output, git: { commit: none }, run: echo implemented }
      - { id: verify, kind: command, cwd: output, git: { commit: none }, run: echo verified }
      - { id: note, kind: command, cwd: output, git: { commit: none }, run: echo noted }
`;

/** A step that doesn't stop when asked, so a cancel takes the whole grace period. */
const STUBBORN = `name: check-stubborn
description: A step that ignores a soft cancel.
inputs:
  notes: { type: git, base: main }
steps:
  - id: grind
    kind: command
    cwd: output
    git: { commit: none }
    run: trap '' TERM; while true; do sleep 1; done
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
    // Only `app` is stacked: `notes` gets no slice branches, so it is one plain PR.
    { id: 'auth-api', title: 'Auth API', description: 'Login and logout **endpoints**.', repos: ['app'], acceptance: ['POST /login returns a session'] },
    { id: 'session-store', title: 'Session store', description: 'Keep sessions in memory.', repos: ['app'], dependsOn: ['auth-api'] },
  ],
};

/** The slice a rerun asks for with the extra context `ADD_SLICE`: its slice list gains it, so its PR has no parent slice. */
const ADD_SLICE = 'Add a slice: audit-log.';
const AUDIT_SLICE = { id: 'audit-log', title: 'Audit log', description: 'Log every login.', repos: ['app'], dependsOn: ['auth-api'] };

/**
 * Stub agent executor: writes the declared outputs, emits a short transcript, costs nothing. The
 * slice list is `SLICES`, plus `AUDIT_SLICE` when the extra context says `ADD_SLICE`.
 */
const stubAgent = {
  async execute(invocation, sink) {
    const extra = await Promise.all(invocation.context.filter(entry => entry.origin === 'extra-context').map(entry => readFile(entry.path, 'utf8')));
    const slices = invocation.prompt.includes('many slices') ? { slices: Array.from({ length: TALL_SLICES }, (_, i) => ({ id: `part-${i + 1}`, title: `Part ${i + 1} of a feature with a title that takes a line of its own`, description: 'One part.' })) } : extra.some(text => text.includes(ADD_SLICE)) ? { slices: [...SLICES.slices, AUDIT_SLICE] } : SLICES;
    sink.message('assistant', 'I will read the scope and cut it into two stackable slices.');
    sink.message('tool', `Read ${invocation.context[0]?.path ?? 'scope.md'}`);
    sink.message('tool', `Write ${join(invocation.outputDir, 'slices.json')}`);
    for (const file of invocation.outputs) {
      await writeFile(join(invocation.outputDir, file), file.endsWith('.json') ? JSON.stringify(slices, null, 2) : `# ${file}\n`);
    }
    const finalMessage = 'Two slices: **auth-api**, then session-store on top of it.';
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

async function setUpProject({ empty = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'limnos-check-')));
  await mkdir(join(root, 'pipelines'));
  await writeFile(join(root, 'pipelines/check-demo.yaml'), PIPELINE);
  // Scoping docs: run ids start with the doc's slug (a short one, and a long one the screens ellipse).
  await writeFile(join(root, 'Checkout V2 scope.md'), '# Checkout v2\n');
  await writeFile(join(root, 'Payments platform migration to the new ledger service.md'), '# Ledger\n');
  if (!empty) {
    await writeFile(join(root, 'pipelines/broken.yaml'), BROKEN);
    await writeFile(join(root, 'pipelines/check-slow.yaml'), SLOW);
    await writeFile(join(root, 'pipelines/check-large.yaml'), LARGE);
    await writeFile(join(root, 'pipelines/check-crack.yaml'), CRACK);
    await writeFile(join(root, 'pipelines/check-tall.yaml'), TALL);
    await writeFile(join(root, 'pipelines/check-stubborn.yaml'), STUBBORN);
    await writeFile(join(root, 'pipelines/check-fire.yaml'), FIRE);
  }
  // `app` looks like a NestJS project, so its review runs dyffle; `notes` is plain, for the fallback.
  await makeRepo(join(root, 'app'), APP_FILES);
  await makeRepo(join(root, 'notes'), { 'README.md': '# notes\n' });
  // A second branch in `app`, one commit ahead of main: the New run form suggests it as a base,
  // and the cracked run starts from it.
  git(join(root, 'app'), 'checkout', '--quiet', '-b', 'feature-x');
  await writeFile(join(root, 'app', 'FEATURE.md'), '# feature-x\n');
  git(join(root, 'app'), 'add', '--all');
  git(join(root, 'app'), 'commit', '--quiet', '-m', 'feature-x');
  git(join(root, 'app'), 'checkout', '--quiet', 'main');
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
  const handleOf = (started, what) => {
    if (!started.ok) {
      throw new Error(`${what}: ${started.errors.map(e => `${e.code} ${e.message}`).join('; ')}`);
    }
    return started.handle;
  };
  const finish = async (started, what, status = 'succeeded') => {
    const run = await handleOf(started, what).done;
    if (run.status !== status) {
      throw new Error(`${what} ended ${run.status}; see ${join(root, 'runs', run.id, 'run.log')}`);
    }
    return run;
  };
  const parent = await finish(await engine.startRun({ pipeline: 'pipelines/check-demo.yaml', inputs: { scope: 'Checkout V2 scope.md' }, repos: { app: join(root, 'app'), notes: join(root, 'notes') } }), 'the first run');
  // Run ids have minute resolution plus a random suffix, so two runs in one minute are fine. The rerun
  // inherits the parent's scope, so its id starts with the same slug.
  const rerun = await finish(await engine.rerun({
    parent: parent.id,
    from: stepPathCodec.parse('build:session-store').value,
    snapshot: true,
    extraContext: { texts: ['Sessions must be revocable per device.'] },
  }), 'the rerun');
  // A patch rerun of the last slice: its review defaults to the parent base. (A patch from an earlier
  // node can't finish here: `implement` appends to `src/app.service.ts`, so re-running it makes the
  // next slice's replayed commit conflict, and a command step can't resolve a conflict.)
  const patch = await finish(await engine.rerun({
    parent: parent.id,
    from: stepPathCodec.parse('build:session-store').value,
    mode: 'patch',
    extraContext: { texts: ['Sessions expire after an hour.'] },
  }), 'the patch rerun');
  // A reforge of the slicer that adds a third slice: against the parent, PR 3 (audit-log) falls back
  // to the run base (`new-slice`).
  const grown = await finish(await engine.rerun({
    parent: parent.id,
    from: stepPathCodec.parse('slice').value,
    snapshot: true,
    extraContext: { texts: [ADD_SLICE] },
  }), 'the rerun with a new slice');
  const large = await finish(await engine.startRun({ pipeline: 'pipelines/check-large.yaml', repos: { notes: join(root, 'notes') } }), 'the large run');
  const tall = await finish(await engine.startRun({ pipeline: 'pipelines/check-tall.yaml', repos: { notes: join(root, 'notes') } }), 'the tall run');
  const cracked = await finish(await engine.startRun({ pipeline: 'pipelines/check-crack.yaml', repos: { app: join(root, 'app') }, bases: { app: 'feature-x' } }), 'the cracked run', 'failed');
  const cancelled = handleOf(await engine.startRun({ pipeline: 'pipelines/check-fire.yaml', inputs: { scope: 'Payments platform migration to the new ledger service.md' }, repos: { app: join(root, 'app') } }), 'the cancelled run');
  await new Promise(resolveStarted => {
    cancelled.subscribe(event => event.type === 'StepStarted' && resolveStarted());
  });
  cancelled.cancel({ force: true });
  await cancelled.done;
  // Left running until the screenshots are taken; `stop` cancels it.
  const fire = handleOf(await engine.startRun({ pipeline: 'pipelines/check-fire.yaml', inputs: { scope: 'Payments platform migration to the new ledger service.md' }, repos: { app: join(root, 'app') } }), 'the running run');
  const paused = await pausedRun(engine, root);
  const pausing = await pausingRun(engine, root);
  const target = await targetRun(engine, root);
  return {
    parent: parent.id, rerun: rerun.id, patch: patch.id, grown: grown.id, large: large.id, tall: tall.id, paused: paused.id, pausing: pausing.runId, target: target.runId, cracked: cracked.id, cancelled: cancelled.runId, fire: fire.runId,
    stop: async () => {
      await pausing.stop();
      await target.stop();
      fire.cancel({ force: true });
      await fire.done;
    },
  };
}

/** Starts a run, once `path` starts asks it to pause; resolves with the started handle. */
async function pauseWhen(engine, started, path, what) {
  if (!started.ok) {
    throw new Error(`${what}: ${started.errors.map(e => `${e.code} ${e.message}`).join('; ')}`);
  }
  const { handle } = started;
  await new Promise((resolvePause, reject) => {
    let asked = false;
    handle.subscribe(event => {
      if (!asked && event.type === 'StepStarted' && event.path === path) {
        asked = true;
        engine.pauseRun(handle.runId).then(result => (Array.isArray(result) ? reject(new Error(`${what}: ${JSON.stringify(result)}`)) : resolvePause()), reject);
      }
    });
  });
  return handle;
}

/** The demo pipeline paused halfway through its first slice: it pauses before `verify`. */
async function pausedRun(engine, root) {
  const what = 'the paused run';
  const handle = await pauseWhen(engine, await engine.startRun({ pipeline: 'pipelines/check-demo.yaml', repos: { app: join(root, 'app'), notes: join(root, 'notes') } }), 'build/01-auth-api/implement', what);
  const run = await handle.done;
  if (run.status !== 'paused') {
    throw new Error(`${what} ended ${run.status}; see ${join(root, 'runs', run.id, 'run.log')}`);
  }
  return run;
}

/** A run on a long step with a pause requested; `stop` cancels it when the check is done. */
async function pausingRun(engine, root) {
  const handle = await pauseWhen(engine, await engine.startRun({ pipeline: 'pipelines/check-slow.yaml', repos: { notes: join(root, 'notes') } }), 'wait', 'the pausing run');
  return { runId: handle.runId, stop: async () => {
    handle.cancel({ force: true });
    await handle.done;
  } };
}

/** A run on a long step started with `pauseAfter: wait`: it shows "Will pause after wait" until the check cancels it. */
async function targetRun(engine, root) {
  const started = await engine.startRun({ pipeline: 'pipelines/check-slow.yaml', repos: { notes: join(root, 'notes') }, pauseAfter: 'wait' });
  if (!started.ok) {
    throw new Error(`the run with a pause target: ${started.errors.map(e => `${e.code} ${e.message}`).join('; ')}`);
  }
  const { handle } = started;
  await new Promise(resolveStarted => {
    handle.subscribe(event => {
      if (event.type === 'StepStarted' && event.path === 'wait') {
        resolveStarted();
      }
    });
  });
  return { runId: handle.runId, stop: async () => {
    handle.cancel({ force: true });
    await handle.done;
  } };
}

/** Picks the first Pause after choice of the field whose label says Pause after. */
async function choosePauseAfter(page) {
  const select = page.locator('.fld', { hasText: 'Pause after' }).locator('select');
  await select.waitFor({ timeout: 10000 });
  await page.waitForFunction(el => el !== null && el.options.length > 1, await select.elementHandle(), { timeout: 10000 });
  await select.selectOption({ index: 1 });
}

/**
 * Types the `app` repo path, waits for its branch suggestions (main and feature-x, in the base
 * field's datalist and its hint), then picks feature-x as the base: the cli line gains `--base`.
 */
async function chooseBase(page) {
  const repoField = page.locator('.fld', { hasText: 'git repo' }).first().locator('input');
  await repoField.waitFor({ timeout: 10000 });
  const listed = page.waitForResponse(r => r.url().includes('/api/repos/branches') && r.status() === 200, { timeout: 10000 });
  await repoField.fill('app');
  await listed;
  const baseField = page.locator('.fld', { hasText: 'base · branch or ref' }).first();
  await baseField.locator('.fnt', { hasText: 'feature-x' }).waitFor({ timeout: 10000 });
  const options = await baseField.locator('datalist option').evaluateAll(list => list.map(option => option.value));
  if (!options.includes('main') || !options.includes('feature-x')) {
    throw new Error(`the base field suggests ${JSON.stringify(options)}, not main and feature-x`);
  }
  await baseField.locator('input').fill('feature-x');
  await baseField.locator('.fnt', { hasText: 'overrides the pipeline' }).waitFor({ timeout: 5000 });
  // The phone's form has no command line.
  const cli = page.locator('.cli');
  if (await cli.count() > 0 && !(await cli.textContent()).includes('--base app=feature-x')) {
    throw new Error(`the cli line has no --base: ${await cli.textContent()}`);
  }
  await baseField.locator('input').focus();
}

/** On a phone, a failed run's row reads the run once it is in view and names the step that failed and its error. */
async function whyCracked(page) {
  if (await page.locator('#lm.phone').count() === 0) {
    return;
  }
  const row = page.locator('.p-row', { hasText: 'check-crack' });
  await row.scrollIntoViewIfNeeded();
  await row.locator('.p-why', { hasText: /temper.*exited with code 1/ }).waitFor({ timeout: 10000 }).catch(async () => {
    throw new Error(`the cracked run's row says "${await row.locator('.p-why').textContent()}", not its step and error`);
  });
  await page.locator('.p-ct').evaluate(scroller => scroller.scrollTo(0, 0));
}

/**
 * The phone's frame: a run opens at the top and ‹ leads back to where Runs was scrolled; More is a
 * modal sheet that Escape closes, giving the focus back. Left open for the screenshot and the tap check.
 */
async function phoneShell(page, runId) {
  const scrollTop = () => page.locator('.p-ct').evaluate(scroller => scroller.scrollTop);
  const row = page.locator(`.p-row.forged a[href="#/run/${runId}"]`);
  await row.scrollIntoViewIfNeeded();
  // The failed rows on the way read their run when they come into view, which moves what is under them.
  await page.waitForTimeout(500);
  const left = await scrollTop();
  if (left === 0) {
    throw new Error('Runs did not scroll');
  }
  await row.click();
  await page.waitForSelector('.p-top a[aria-label="Back"]', { timeout: 5000 });
  if (await scrollTop() !== 0) {
    throw new Error(`the run opened at ${await scrollTop()}px, not at the top`);
  }
  await page.locator('.p-top a[aria-label="Back"]').click();
  await page.waitForSelector('.p-chips', { timeout: 5000 });
  if (Math.abs(await scrollTop() - left) > 1) {
    throw new Error(`‹ opened Runs at ${await scrollTop()}px, not at ${left}px where it was left`);
  }
  const more = page.locator('.p-nav button');
  await more.click();
  await page.locator('dialog.p-sheet[open]', { hasText: 'Theme' }).waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.waitForSelector('dialog.p-sheet', { state: 'detached', timeout: 5000 });
  if (!await more.evaluate(button => button === button.ownerDocument.activeElement)) {
    throw new Error('closing the sheet did not give the focus back to More');
  }
  await more.click();
  await page.waitForSelector('dialog.p-sheet[open]', { timeout: 5000 });
}

/**
 * Back closes the open sheet first. However a sheet closes, its entry goes with it: the next back leaves the
 * screen. Links in a sheet go on from the screen under it, and a reload with a sheet open leaves no dead back.
 */
async function sheetHistory(page, runs) {
  const at = async hash => {
    await page.waitForFunction(wanted => location.hash.startsWith(wanted), hash, { timeout: 5000 }).catch(() => { // eslint-disable-line no-undef -- runs in the browser
      throw new Error(`expected ${hash}, the page is at ${page.url()}`);
    });
  };
  const back = () => page.evaluate(() => history.back()); // eslint-disable-line no-undef -- runs in the browser
  const run = `#/run/${runs.paused}`;
  const openMenu = async () => {
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.waitForSelector('dialog.p-sheet[open]', { timeout: 5000 });
  };
  const closed = () => page.waitForSelector('dialog.p-sheet', { state: 'detached', timeout: 5000 });
  const toRun = async () => {
    await go(page, run);
    await page.waitForSelector('.p-hd', { timeout: 5000 });
  };
  await toRun();
  await openMenu();
  await backClosesSheet(page);
  // Closed by ✕, Escape and a tap beside it.
  for (const close of [() => page.getByRole('button', { name: 'Close' }).click(), () => page.keyboard.press('Escape'), () => page.mouse.click(200, 20)]) {
    await openMenu();
    await close();
    await closed();
    await page.waitForTimeout(100);
    await back();
    await at('#/runs');
    await toRun();
  }
  // One sheet after another is one entry.
  await openMenu();
  await page.getByRole('button', { name: 'Cancel run…' }).click();
  await page.locator('dialog.p-sheet[open]', { hasText: 'Cancel this run?' }).waitFor({ timeout: 5000 });
  await backClosesSheet(page);
  // A link in a sheet, then back: the run, without a stop in between.
  await openMenu();
  await page.getByRole('link', { name: /Reforge or patch/ }).click();
  await at(`${run}/rerun`);
  await back();
  await page.waitForSelector('.p-hd', { timeout: 5000 });
  await back();
  await at('#/runs');
  // A link that also closes its sheet, and one to where the page is.
  await page.locator('.p-chip', { hasText: 'All pipelines' }).click();
  await page.locator('dialog a.p-row', { hasText: 'check-demo' }).click();
  await at('#/runs?pipeline=check-demo');
  await closed();
  await page.locator('.p-chip', { hasText: 'check-demo' }).click();
  await page.locator('dialog a.p-row', { hasText: 'check-demo' }).click();
  await closed();
  await page.waitForTimeout(100);
  await back();
  await page.waitForFunction(() => location.hash === '#/runs', undefined, { timeout: 5000 }); // eslint-disable-line no-undef -- runs in the browser
  await toRun();
  await openMenu();
  await page.reload();
  await page.waitForSelector('.p-hd', { timeout: 10000 });
  await page.waitForTimeout(200);
  await back();
  await at('#/runs');
  await toRun();
  await page.locator('.p-top a[aria-label="Back"]').click();
  await at('#/runs');
  await toRun();
  await openMenu();
}

/**
 * A run on the phone: its status, its bottom bar (the main action, the one next to it, then ⋯), the
 * card of the step it is on or stopped at, and which slices start open. Nothing to do on the desktop.
 */
async function phoneRun(page, { status, actions, card, open }) {
  if (await page.locator('#lm.phone').count() === 0) {
    return;
  }
  const same = (what, found, wanted) => {
    if (JSON.stringify(found) !== JSON.stringify(wanted)) {
      throw new Error(`the ${status} run's ${what}: ${JSON.stringify(found)}, not ${JSON.stringify(wanted)}`);
    }
  };
  await page.locator('.p-bar .grow', { hasText: actions[0] }).waitFor({ timeout: 15000 });
  same('status', await page.locator('.p-word').textContent(), status);
  same('actions', await page.locator('.p-bar > *').allTextContents(), [...actions, '⋯']);
  if (card !== undefined) {
    await page.locator('.p-card', { hasText: card }).waitFor({ timeout: 5000 }).catch(async () => {
      throw new Error(`the ${status} run's card says "${(await page.locator('.p-card').allTextContents()).join(' | ')}"`);
    });
  }
  if (open !== undefined) {
    same('open slices', await page.locator('button.p-row[aria-expanded=true] .mono').allTextContents(), open);
  }
  if (new URL(page.url()).hash.includes('node=')) {
    throw new Error(`opening a run went on to a step: ${page.url()}`);
  }
}

/** On the phone a failed step opens at the end of its log; on its side the log is longer than the screen. */
async function failedStepAtEnd(page) {
  if (await page.locator('#lm.phone').count() === 0) {
    return;
  }
  await page.locator('pre.log', { hasText: 'the blade cracked in the quench' }).waitFor({ timeout: 5000 });
  const left = await page.locator('.p-ct').evaluate(scroller => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
  if (left > 1) {
    throw new Error(`the failed step opened ${left}px above the end of its log`);
  }
}

/** The ⋯ of a run: Cancel is off for a run started elsewhere, and Copy id works without `navigator.clipboard` (plain http on the LAN). */
async function runActionsSheet(page, runId) {
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }));
  await page.getByRole('button', { name: 'More actions' }).click();
  const sheet = page.locator('dialog.p-sheet[open]');
  await sheet.getByRole('button', { name: /Copy id/ }).click();
  await sheet.getByText('Copied').waitFor({ timeout: 5000 });
  // What was copied, pasted into a field of the sheet.
  const field = await sheet.locator('.p-shb').evaluateHandle(body => body.appendChild(body.ownerDocument.createElement('input')));
  await field.focus();
  await page.keyboard.press('ControlOrMeta+V');
  const pasted = await field.evaluate(input => input.value);
  await field.evaluate(input => input.remove());
  if (pasted !== runId) {
    throw new Error(`Copy id copied "${pasted}", not ${runId}`);
  }
  if (!await sheet.getByRole('button', { name: /Cancel run.*Ctrl-C/ }).isDisabled()) {
    throw new Error('Cancel is on for a run this server didn\'t start');
  }
}

/** Cancel asks first; a paused run has no step to force. */
async function askToCancel(page) {
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('button', { name: 'Cancel run…' }).click();
  const sheet = page.locator('dialog.p-sheet[open]', { hasText: 'Cancel this run?' });
  await sheet.getByRole('button', { name: 'Keep it paused' }).waitFor({ timeout: 5000 });
  if (await sheet.locator('input[type=checkbox]').count() > 0) {
    throw new Error('Force is offered for a paused run');
  }
}

/** A pause the server refuses says why above the bottom bar, and Pause works again. */
async function failedPause(page) {
  await page.route('**/pause', route => route.fulfill({ status: 500, json: { message: 'the run folder is read-only' } }));
  const pause = page.locator('.p-bar button', { hasText: 'Pause' });
  await pause.click();
  await page.locator('.p-notice', { hasText: 'the run folder is read-only' }).waitFor({ timeout: 5000 });
  if (await pause.isDisabled()) {
    throw new Error('Pause stays off after a failed call');
  }
}

/** A slice unfolds, its step opens at the top on a screen of its own, and ‹ finds the slice open and the scroll as it was. */
async function intoAStepAndBack(page) {
  const scroller = page.locator('.p-ct');
  const scrollTop = () => scroller.evaluate(element => element.scrollTop);
  await page.locator('button.p-row', { hasText: '02 session-store' }).click();
  await page.locator('button.p-row', { hasText: 'Details' }).click();
  const step = page.locator('a.p-row', { hasText: 'verify' });
  await scroller.evaluate(element => element.scrollTo(0, 150));
  const left = await scrollTop();
  await step.click();
  await page.locator('.p-top h1', { hasText: 'build:02/verify' }).waitFor({ timeout: 5000 });
  if (left === 0 || await scrollTop() !== 0) {
    throw new Error(`the run was left at ${left}px and the step opened at ${await scrollTop()}px`);
  }
  await page.locator('.tab', { hasText: 'Commits' }).click();
  await page.locator('.p-top a[aria-label="Back"]').click();
  await step.waitFor({ timeout: 5000 });
  if (Math.abs(await scrollTop() - left) > 1) {
    throw new Error(`‹ opened the run at ${await scrollTop()}px, not at ${left}px where it was left`);
  }
}

/**
 * A long run at a small size: its bars are drawn, and ‹ from a step finds the place it was left at, also when what
 * is above it changes height after the page is back (the slices' titles, read again, arrive late).
 */
async function tallRunAndBack(page) {
  await page.setViewportSize({ width: 360, height: 740 });
  const scroller = page.locator('.p-ct');
  const scrollTop = () => scroller.evaluate(element => element.scrollTop);
  const bar = await page.locator('.p-hd .p-bars i').first().boundingBox();
  if (bar === null || bar.width < 1) {
    throw new Error(`the progress bars are ${bar?.width ?? 0}px wide`);
  }
  await page.locator('button.p-row', { hasText: /^03/ }).click();
  await scroller.evaluate(element => element.scrollTo(0, 700));
  await page.waitForTimeout(200);
  const left = await scrollTop();
  if (left !== 700) {
    throw new Error(`the run scrolled to ${left}px, not 700px`);
  }
  await page.locator('a.p-row', { hasText: 'verify' }).evaluate(link => link.click());
  await page.locator('.p-top h1', { hasText: 'build:03/verify' }).waitFor({ timeout: 5000 });
  await page.route('**/output/slices', async route => {
    await new Promise(done => setTimeout(done, 400));
    await route.continue();
  });
  await page.locator('.p-top a[aria-label="Back"]').click();
  await page.locator('button.p-row', { hasText: /^03/ }).waitFor({ timeout: 5000 });
  // Something above grows late, as an error's log or the review's summary does.
  await page.locator('.p-hd').evaluate(head => setTimeout(() => {
    head.style.paddingBottom = '160px';
  }, 300));
  await page.waitForTimeout(900);
  if (Math.abs(await scrollTop() - left) > 1) {
    throw new Error(`‹ opened the run at ${await scrollTop()}px, not at ${left}px where it was left`);
  }
  // From the first touch on the place is the user's.
  await page.mouse.move(180, 400);
  await page.mouse.wheel(0, 200);
  await page.waitForTimeout(300);
  if (await scrollTop() <= left) {
    throw new Error('the user cannot scroll away from the place that was restored');
  }
  await page.setViewportSize({ width: 390, height: 844 });
}

/** An accepted cancel shows until the step has stopped: no Pause, Force cancel under ⋯, also after going into the step and back. */
async function cancelling(page) {
  const runId = await page.evaluate(async () => {
    const response = await fetch('/api/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pipeline: 'pipelines/check-stubborn.yaml', repos: { notes: 'notes' } }) });
    return (await response.json()).runId;
  });
  await go(page, `#/run/${runId}`);
  await page.locator('.p-card.hot', { hasText: 'grind' }).waitFor({ timeout: 10000 });
  // The shell has set its trap.
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('button', { name: 'Cancel run…' }).click();
  await page.locator('dialog .p-bar button', { hasText: 'Cancel run' }).click();
  const strip = page.locator('.p-strip', { hasText: 'Cancelling… the current step is being stopped' });
  await strip.waitFor({ timeout: 2000 });
  if (await page.locator('.p-bar button', { hasText: 'Pause' }).count() > 0) {
    throw new Error('Pause is offered while the run is being cancelled');
  }
  await page.locator('.p-card.hot').click();
  await page.locator('.p-top a[aria-label="Back"]').click();
  await strip.waitFor({ timeout: 2000 });
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('button', { name: 'Force cancel…' }).click();
  await page.locator('dialog .p-bar button', { hasText: 'Force cancel' }).click();
  await page.locator('.p-word', { hasText: 'cancelled' }).waitFor({ timeout: 4000 });
  if (await strip.count() > 0) {
    throw new Error('the run ended and still says it is cancelling');
  }
}

async function featureBaseInHeader(page) {
  if (await page.locator('#lm.phone').count() > 0) {
    await page.locator('button.p-row', { hasText: 'Branches' }).click();
    await page.locator('.p-kv dt', { hasText: 'feature-x@' }).waitFor({ timeout: 5000 });
    return;
  }
  await page.locator('.facts', { hasText: 'feature-x@' }).first().waitFor({ timeout: 10000 }).catch(async () => {
    throw new Error(`the run header doesn't show feature-x@…: ${await page.locator('.facts').first().textContent()}`);
  });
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
  ].flatMap(([problem, fix, priority]) => [1, 2].map(n => ({
    file: `src/${SLICES.slices[n - 1].id}/${SLICES.slices[n - 1].id}.service.ts`,
    symbol: `Slice${n}Service.handle`,
    line: 6,
    problem,
    fix,
    priority,
  }))).concat([{ file: 'src/app.service.ts', problem: 'The SLICE_* constants are appended one per slice, with no list of them.', fix: 'Export one SLICES array next to the constants.', priority: 'nice' }]),
  notes: [{ file: 'NOTES.md', line: 3, problem: 'The notes name no slices.', fix: 'List the two slices by id.', priority: 'nice' }],
};

/**
 * The pipeline fix the stub buddy proposes when a message mentions the pipeline: the `slice` step's
 * prompt in the run's `pipeline.yaml` (the snapshot of PIPELINE), as a diff against that file.
 */
const PIPELINE_FIX = (() => {
  const lines = PIPELINE.split('\n');
  const at = lines.findIndex(line => line.trim().startsWith('prompt: Slice the scope'));
  const old = lines[at];
  const diff = [
    '--- a/pipeline.yaml',
    '+++ b/pipeline.yaml',
    `@@ -${at},3 +${at},3 @@`,
    ` ${lines[at - 1]}`,
    `-${old}`,
    `+${old.replace('stackable parts.', 'stackable parts, one reviewable PR each, and say what each slice must not touch.')}`,
    ` ${lines[at + 1]}`,
    '',
  ].join('\n');
  return {
    kind: 'pipeline',
    pipeline: { target: 'pipeline.yaml', step: 'slice', diff },
    problem: 'The slicer is never told what a slice must leave alone, so both slices append to `app.service.ts`.',
    fix: 'Ask the slice step to say, per slice, which files it must not touch.',
    priority: 'must',
  };
})();

/** The output fix the stub buddy proposes in a step's review: a line of the `scope` step's `scope` output. */
const STEP_FIX = { output: 'scope', line: 3, problem: 'The scope names no non-goals, so every slice may grow.', fix: 'Add an "Out of scope" list to the scope.', priority: 'must' };

/**
 * Stub Review Buddy: a scripted agent, so the check costs nothing. The first turn greets; "done"
 * finishes the review; a message about the pipeline gets a pipeline fix; any other message gets a
 * short answer and one proposed fix.
 */
const stubBuddy = {
  async run(turn, sink) {
    const say = async text => {
      for (const word of text.split(/(?<= )/)) {
        sink.text(word);
        await new Promise(done => setTimeout(done, 5));
      }
    };
    // A step's buddy works in the node's output folder under `runs/`; a PR's in a checkout of its head.
    const step = /[\\/]runs[\\/]/.test(turn.cwd);
    const repo = existsSync(join(turn.cwd, 'NOTES.md')) ? 'notes' : 'app';
    if (step) {
      if (turn.sessionId === undefined) {
        await say('This step wrote **the scope**: three bullets, one per part of the feature.');
      } else if (/\bdone\b/i.test(turn.prompt)) {
        sink.toolUse('finish_review');
        await turn.tools.finishReview('The scope is short. One fix: say what is out of scope.');
      } else {
        sink.toolUse('Read');
        await say('The scope lists what to build but never what to leave out. I propose a fix.');
        sink.toolUse('propose_fix');
        await turn.tools.proposeFix(STEP_FIX);
      }
      return { ok: true, sessionId: 'check-step-session' };
    }
    if (turn.sessionId === undefined) {
      await say(repo === 'app'
        ? 'This PR adds **a slice service** under `src/` and a constant for it in `app.service.ts`. Start with its `handle`.'
        : 'This PR adds `NOTES.md`: one line on how the feature was built.');
    } else if (/\bdone\b/i.test(turn.prompt)) {
      sink.toolUse('finish_review');
      await turn.tools.finishReview('The services are small and alike. One fix: trim input once, at the edge.');
    } else if (/\bpipeline\b/i.test(turn.prompt)) {
      sink.toolUse('Read');
      await say('Both slices append to `app.service.ts` because the `slice` step never says what a slice must leave alone. That is the pipeline, not this PR.');
      sink.toolUse('propose_fix');
      const answer = await turn.tools.proposeFix(PIPELINE_FIX);
      if (!answer.startsWith('Proposed')) {
        await say(`It is already in: ${answer}`);
      }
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
    { name: 'home', hash: '#/', ready: ':is(.home .fcard, .p-card)', act: sameWidthRows },
    { name: 'runs', hash: '#/runs', act: whyCracked },
    { name: 'run-outputs', hash: `${run}?node=slice&tab=out` },
    { name: 'run-transcript', hash: `${run}?node=slice&tab=tx` },
    { name: 'run-logs', hash: `#/run/${runs.parent}?node=${encodeURIComponent('build/02-session-store/verify')}&tab=logs` },
    { name: 'run-commits', hash: `${run}?node=${encodeURIComponent(slice)}&tab=commits` },
    { name: 'run-branches', hash: `${run}?node=build&tab=br` },
    { name: 'run-slices', hash: `${run}?node=build&tab=sl` },
    { name: 'run-succeeded', hash: `#/run/${runs.parent}`, ready: ':is(.rh, .p-hd)', act: page => phoneRun(page, { status: 'succeeded', actions: ['Review changes'], open: [] }) },
    { name: 'run-running', hash: `#/run/${runs.fire}`, ready: ':is(.rh, .p-hd)', act: page => phoneRun(page, { status: 'running', actions: ['Review so far', 'Pause'], card: /^Now.*smelt/ }) },
    { name: 'run-failed', hash: `#/run/${runs.cracked}`, ready: ':is(.rh, .p-hd)', act: page => phoneRun(page, { status: 'failed', actions: ['Reforge…', 'Review'], card: /temper.*exited with code 1.*the blade cracked in the quench/ }) },
    { name: 'run-cancelled', hash: `#/run/${runs.cancelled}`, ready: ':is(.rh, .p-hd)', act: page => phoneRun(page, { status: 'cancelled', actions: ['Reforge…', 'Review'], card: /cancelled during smelt/ }) },
    { name: 'run-cancel', hash: `#/run/${runs.paused}`, phoneOnly: true, ready: '.p-hd', act: askToCancel },
    { name: 'run-call-failed', hash: `#/run/${runs.fire}`, phoneOnly: true, ready: '.p-hd', act: failedPause, expect: [{ method: 'POST', path: `/api/runs/${runs.fire}/pause`, status: 500 }] },
    { name: 'run-failed-step', hash: `#/run/${runs.cracked}?node=temper&tab=logs`, act: failedStepAtEnd },
    { name: 'run-reused', hash: run, ready: ':is(.rh, .p-hd)', act: page => phoneRun(page, { status: 'succeeded', actions: ['Review changes'] }) },
    { name: 'run-slice', hash: `${run}?node=${encodeURIComponent('build/02-session-store')}` },
    { name: 'run-actions', hash: `#/run/${runs.fire}`, phoneOnly: true, ready: '.p-hd', act: page => runActionsSheet(page, runs.fire) },
    { name: 'run-steps', hash: `#/run/${runs.parent}`, phoneOnly: true, ready: '.p-hd', act: intoAStepAndBack },
    { name: 'run-tall', hash: `#/run/${runs.tall}`, phoneOnly: true, ready: '.p-hd', act: tallRunAndBack },
    { name: 'run-paused', hash: `#/run/${runs.paused}`, ready: ':is(.rh button.pri, .p-hd)', act: page => phoneRun(page, { status: 'paused', actions: ['Resume', 'Review'], open: ['01 auth-api'] }) },
    { name: 'run-paused-slice', hash: `#/run/${runs.paused}?node=${encodeURIComponent('build/01-auth-api')}`, ready: ':is(.rh button.pri, .p-hd)' },
    { name: 'run-pausing', hash: `#/run/${runs.pausing}`, ready: ':is(.strip.pause, .p-strip.h)', act: page => phoneRun(page, { status: 'running', actions: ['Review so far'] }) },
    // The runs list's "will pause after wait" pill is on the `runs` screen above.
    { name: 'run-will-pause', hash: `#/run/${runs.target}`, ready: ':is(.strip.pause, .p-strip.h)', act: page => phoneRun(page, { status: 'running', actions: ['Review so far', 'Pause now'] }) },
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
          const top = document.querySelector('#lm :is(.top, .p-top)').getBoundingClientRect();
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
    { name: 'new-run-pause-after', hash: '#/new?pipeline=pipelines%2Fcheck-demo.yaml', act: choosePauseAfter },
    { name: 'new-run-base', hash: '#/new?pipeline=pipelines%2Fcheck-demo.yaml', act: chooseBase },
    // The cracked run started from `feature-x`: its header names that base.
    { name: 'run-feature-x', hash: `#/run/${runs.cracked}`, ready: ':is(.facts, .p-hd)', act: featureBaseInHeader },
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
    {
      name: 'rerun-pause-after',
      hash: `#/run/${runs.parent}/rerun?from=build%3A02&mode=reforge`,
      ready: '.pv',
      act: async page => {
        await choosePauseAfter(page);
        await page.waitForSelector('.pz', { timeout: 10000 });
      },
    },
    { name: 'sheet-back', hash: '#/runs', phoneOnly: true, ready: '.p-card', act: page => sheetHistory(page, runs) },
    { name: 'phone-shell', hash: '#/runs', phoneOnly: true, ready: '.p-card', act: page => phoneShell(page, runs.parent) },
    ...onDesktop([
      ...reviewScreens(runs.parent),
      ...stepScreens(runs.parent, runs.paused, runs.large),
      ...pipelineScreens(runs.rerun),
      ...baseScreens(runs.rerun, runs.parent),
      ...patchBaseScreens(runs.patch, runs.grown),
    ]),
    ...phoneReviewScreens(runs),
    { name: 'run-cancelling', hash: '#/runs', phoneOnly: true, ready: '.p-card', act: cancelling },
  ];
}

/** The desktop's review flow; a phone has screens of its own ({@link phoneReviewScreens}). */
function onDesktop(list) {
  return list.map(screen => ({ ...screen, desktopOnly: true }));
}

/**
 * The review base toggle, on the reforge rerun (its default is the run base): "vs parent run" and
 * "vs main" in the PR header; picking the parent writes `base=parent`, and a picker click keeps it.
 * The check's commands are deterministic, so a regenerated slice equals its parent's: against the
 * parent it has no changes. On the first run, a stale `base=parent` (422) is dropped from the URL.
 */
function baseScreens(rerunId, parentId, pr = 'app:2', other = 'app:1') {
  const review = (runId, query) => `#/run/${runId}/review?${new URLSearchParams(query).toString()}`;
  const toggle = '.rvfh .segb[aria-label="Review base"]';
  const urlBase = () => new URLSearchParams(location.hash.split('?')[1] ?? '').get('base'); // eslint-disable-line no-undef -- runs in the browser
  return [
    { name: 'review-base', hash: review(rerunId, { subject: pr }), act: async page => {
      await reviewReady(page, pr);
      await page.waitForSelector(toggle, { timeout: 10000 }).catch(() => {
        throw new Error('a rerun\'s review shows no review base toggle');
      });
      const labels = await page.locator(`${toggle} a`).allTextContents();
      const on = await page.locator(`${toggle} a.on`).allTextContents();
      if (labels.join('|') !== 'vs parent run|vs main' || on.join('|') !== 'vs main') {
        throw new Error(`the base toggle reads ${JSON.stringify(labels)} with ${JSON.stringify(on)} on, not "vs parent run" and "vs main" with "vs main" on`);
      }
    } },
    { name: 'review-base-parent', hash: review(rerunId, { subject: pr }), act: async page => {
      await reviewReady(page, pr);
      await collapseBuddy(page);
      await page.locator(`${toggle} a`, { hasText: 'vs parent run' }).click();
      await page.waitForFunction(`(${urlBase.toString()})() === 'parent'`, undefined, { timeout: 5000 });
      await page.waitForSelector(`${toggle}[data-base="parent"]`, { timeout: 10000 }).catch(() => {
        throw new Error('picking "vs parent run" did not show the PRs against the parent');
      });
      await pickPr(page, other);
      await page.waitForSelector(`.rvk .rvki.on[data-pr="${other}"]`, { state: 'attached', timeout: 10000 });
      if (await page.evaluate(urlBase) !== 'parent') {
        throw new Error('a picker click dropped the review base from the URL');
      }
      await page.waitForSelector(`${toggle}[data-base="parent"]`, { timeout: 10000 });
    } },
    { name: 'review-base-stale', hash: review(parentId, { subject: other, base: 'parent' }), expect: [{ method: 'GET', path: `/api/runs/${parentId}/review`, status: 422 }], act: async page => {
      await page.waitForSelector(`.rvk .rvki.on[data-pr="${other}"]`, { state: 'attached', timeout: WAIT });
      await page.waitForFunction(`(${urlBase.toString()})() === null`, undefined, { timeout: 10000 }).catch(() => {
        throw new Error('a stale base=parent on a run without a parent stayed in the URL');
      });
      if (await page.locator(toggle).count() > 0) {
        throw new Error('a first run\'s review shows the review base toggle');
      }
    } },
  ];
}

/**
 * The review base on the patch rerun, whose default is the parent: opened with no `base`, the toggle
 * has "vs patch branch" on and the frame shows the parent diff; "vs main" moves the frame to the run
 * base and writes `base=run`. On the rerun whose slice list grew, PR 3 (audit-log) is a slice the
 * parent doesn't have, so against the parent its header and picker row note the fallback to the run base.
 */
function patchBaseScreens(patchId, grownId, pr = 'app:2', added = 'app:3') {
  const review = (query, runId = patchId) => `#/run/${runId}/review?${new URLSearchParams(query).toString()}`;
  const toggle = '.rvfh .segb[aria-label="Review base"]';
  const urlBase = () => new URLSearchParams(location.hash.split('?')[1] ?? '').get('base'); // eslint-disable-line no-undef -- runs in the browser
  const srcEnds = end => `document.querySelector('iframe.rvf')?.getAttribute('src')?.endsWith(${JSON.stringify(end)}) === true`;
  return [
    { name: 'review-base-patch', hash: review({ subject: pr }), act: async page => {
      await reviewReady(page, pr);
      await page.waitForSelector(`${toggle}[data-base="parent"]`, { timeout: 10000 }).catch(() => {
        throw new Error('a patch rerun\'s review, opened with no base, does not show the parent base');
      });
      const labels = await page.locator(`${toggle} a`).allTextContents();
      const on = await page.locator(`${toggle} a.on`).allTextContents();
      if (labels.join('|') !== 'vs patch branch|vs main' || on.join('|') !== 'vs patch branch') {
        throw new Error(`the patch rerun's base toggle reads ${JSON.stringify(labels)} with ${JSON.stringify(on)} on, not "vs patch branch" on and "vs main"`);
      }
      const src = await page.locator('iframe.rvf').getAttribute('src');
      if (!src?.endsWith('/parent/diff')) {
        throw new Error(`the patch rerun's frame shows ${src}, not the parent diff`);
      }
      if (await page.evaluate(urlBase) !== null) {
        throw new Error('opening the review wrote a base into the URL');
      }
    } },
    { name: 'review-base-patch-main', hash: review({ subject: pr }), act: async page => {
      await reviewReady(page, pr);
      await collapseBuddy(page);
      await page.locator(`${toggle} a`, { hasText: 'vs main' }).click();
      await page.waitForFunction(`(${urlBase.toString()})() === 'run'`, undefined, { timeout: 5000 }).catch(() => {
        throw new Error('picking "vs main" did not write base=run');
      });
      await page.waitForFunction(srcEnds('/run/diff'), undefined, { timeout: 10000 }).catch(async () => {
        throw new Error(`after "vs main" the frame shows ${await page.locator('iframe.rvf').getAttribute('src')}, not the run diff`);
      });
      await page.waitForSelector(`${toggle}[data-base="run"]`, { timeout: 10000 });
    } },
    { name: 'review-base-new-slice', hash: review({ subject: added, base: 'parent' }, grownId), act: async page => {
      await reviewReady(page, added);
      await collapseBuddy(page);
      await page.waitForSelector('.rvfh .bfn', { timeout: 10000 }).catch(() => {
        throw new Error('a new slice\'s PR header has no fallback note under the parent base');
      });
      if (await page.locator(`.rvk .rvki[data-pr="${added}"] .bfn`).count() === 0) {
        throw new Error('a new slice\'s picker row has no fallback note');
      }
      if (await page.locator(`.rvk .rvki[data-pr="${pr}"] .bfn`).count() > 0) {
        throw new Error('a slice the parent has shows a fallback note');
      }
    } },
  ];
}

/** The screens of the project with no runs. */
const EMPTY_SCREENS = [{ name: 'home-empty', hash: '#/', ready: ':is(.home .cold, .p-empty)', act: sameWidthRows }];

/**
 * Home's volcano is a centred `<pre>` of monospace rows, so a row only renders right when it is
 * exactly its character count times one character wide. Rows differ in length (short smoke rows
 * against the full ground row), so each row is held to its own count: a class clash that pads or
 * resizes the spans (M1) makes some row wider than its characters and fails the check.
 */
async function sameWidthRows(page) {
  /* eslint-disable no-undef -- runs in the browser */
  const rows = await page.evaluate(() => [...document.querySelectorAll('.home pre.vol')].map(pre => {
    const probe = document.createElement('div');
    probe.style.cssText = 'display:inline-block;padding:0;margin:0;border:0';
    probe.textContent = 'M'.repeat(100);
    pre.append(probe);
    const char = probe.getBoundingClientRect().width / 100;
    probe.remove();
    return [...pre.children].map(row => {
      const chars = row.textContent.replace(/\n$/, '').length;
      // a row with coloured runs has one rect per run, so measure its extent on its own line
      const rects = [...row.getClientRects()];
      const line = rects.filter(r => r.top === rects[0]?.top);
      const width = line.length ? Math.max(...line.map(r => r.right)) - Math.min(...line.map(r => r.left)) : 0;
      return { chars, width, expected: chars * char };
    });
  }));
  /* eslint-enable no-undef */
  for (const [i, pre] of rows.entries()) {
    for (const [j, row] of pre.entries()) {
      if (Math.abs(row.width - row.expected) > 1) {
        throw new Error(`pre.vol #${i} row ${j}: ${row.chars} characters render ${row.width.toFixed(1)}px wide, `
          + `expected ${row.expected.toFixed(1)}px`);
      }
    }
  }
}

/**
 * A pipeline fix, on the rerun's review so the parent's Patch screens keep their code-only list: the
 * buddy's pipeline card with its diff, the "Pipeline fixes" group of the Fixes tab, and the Rerun
 * with fixes panel in Reforge-only mode (Patch off with the reason, the suggested pipeline's diff,
 * the preview asked with `pipelineDir`).
 */
function pipelineScreens(runId, pr = 'app:1') {
  const review = `#/run/${runId}/review?${new URLSearchParams({ pr }).toString()}`;
  return [
    { name: 'buddy-pipeline-card', hash: review, grow: false, act: async page => {
      await reviewReady(page, pr);
      await ensurePipelineCard(page);
    } },
    { name: 'buddy-pipeline-fixes', hash: review, grow: false, act: async page => {
      await reviewReady(page, pr);
      await ensurePipelineLogged(page);
      await page.locator('.bdt button', { hasText: 'Fixes' }).click();
      await page.waitForSelector('.bdsh:has-text("Pipeline fixes")', { timeout: 5000 }).catch(() => {
        throw new Error('the Fixes tab shows no "Pipeline fixes" group after a pipeline fix was logged');
      });
    } },
    { name: 'fix-rerun-pipeline', hash: review, grow: false, act: async page => {
      await reviewReady(page, pr);
      await ensurePipelineLogged(page);
      const preview = page.waitForRequest(r => r.url().includes('/rerun/preview'), { timeout: 30000 });
      await ensureDone(page);
      await page.locator('button[data-review-done]').click();
      await page.waitForSelector('.frp [data-suggested-pipeline] pre.dfb', { timeout: 10000 }).catch(() => {
        throw new Error('the rerun panel shows no suggested pipeline diff');
      });
      const body = JSON.parse((await preview).postData() ?? '{}');
      if (body.mode !== 'reforge' || typeof body.pipelineDir !== 'string' || body.snapshot !== undefined) {
        throw new Error(`the preview is not a Reforge with the suggested pipeline: ${JSON.stringify(body).slice(0, 300)}`);
      }
      if (!await page.locator('.frp button.mode', { hasText: 'Patch' }).isDisabled() || await page.locator('.frp [data-patch-blocked]').count() === 0) {
        throw new Error('Patch is not off, with its reason, for a pipeline change');
      }
      if (await page.locator('.frp button.mode.on', { hasText: 'Reforge' }).count() === 0) {
        throw new Error('Reforge is not chosen for a pipeline change');
      }
      await page.waitForSelector('.frp .pv, .frp table', { timeout: 10000 }).catch(() => undefined);
    } },
  ];
}

/** A step's review: its subject key is `~steps/<storage path>`, with the output shown. */
function stepReview(runId, path, output) {
  return `#/run/${runId}/review?${new URLSearchParams({ subject: `~steps/${path}`, output }).toString()}`;
}

/**
 * The step-output review: the Steps group of the picker, an md output with a saved line comment
 * (it survives a reload; another is edited and removed), the Viewed tick and the picker's count, a
 * slices output, the How it was made tab, a step of the paused run that didn't run, the step's
 * buddy with a logged output fix, and Rerun with fixes opened from the step with a `## Step` section.
 */
function stepScreens(runId, pausedId, largeId) {
  const scope = stepReview(runId, 'scope', 'scope');
  return [
    { name: 'step-picker', hash: scope, act: async page => {
      await stepReady(page, 'scope');
      const rows = await page.locator('.rvk [data-group="steps"] a.oi').count();
      if (rows < 3) {
        throw new Error(`the Steps group lists ${rows} outputs, expected scope, slice's and report`);
      }
      if (await page.locator('.rvk [data-group="steps"] a.oi.on').count() !== 1) {
        throw new Error('the Steps group marks no output as shown');
      }
    } },
    { name: 'step-md-comment', hash: scope, act: async page => {
      await stepReady(page, 'scope');
      await stepComment(page);
    } },
    { name: 'step-md-lists', hash: stepReview(runId, 'report', 'report'), act: async page => {
      await stepReady(page, 'report');
      await mdListsRead(page);
    } },
    { name: 'step-viewed', hash: scope, act: async page => {
      await stepReady(page, 'scope');
      const count = page.locator('.rvk .stg .cnt');
      const before = await count.textContent();
      const pressed = await page.locator('.ovv').getAttribute('aria-pressed');
      await page.locator('.ovv').click();
      await page.waitForFunction(was => document.querySelector('.rvk .stg .cnt')?.textContent !== was, before, { timeout: 5000 }).catch(async () => { // eslint-disable-line no-undef -- runs in the browser
        throw new Error(`the picker still says "${before}" after Viewed was toggled (was ${pressed})`);
      });
      if (await page.locator('.ovv').getAttribute('aria-pressed') === pressed) {
        throw new Error('the Viewed toggle did not change');
      }
    } },
    { name: 'step-slices', hash: stepReview(runId, 'slice', 'slices'), act: async page => {
      await stepReady(page, 'slice');
      await page.waitForSelector('.ovw .ovs[data-slice]', { timeout: 5000 }).catch(() => {
        throw new Error('the slices output shows no slice cards');
      });
    } },
    { name: 'step-making', hash: scope, act: async page => {
      await stepReady(page, 'scope');
      await page.locator('.ovtb button', { hasText: 'How it was made' }).click();
      await page.waitForSelector('.ovw .ovm section, .ovw .ovban', { timeout: 10000 });
      if (await page.locator('.ovw .ovban').count() > 0) {
        throw new Error(`How it was made failed: ${await page.locator('.ovw .ovban').textContent()}`);
      }
    } },
    { name: 'step-too-large', hash: stepReview(largeId, 'dump', 'dump'), act: async page => {
      await stepReady(page, 'dump');
      const note = page.locator('.ovw [data-too-large]');
      await note.waitFor({ timeout: 5000 }).catch(() => {
        throw new Error('the output just over 1 MiB shows no too-large note');
      });
      if (!(await note.textContent()).includes('Too large to show')) {
        throw new Error(`the too-large note says "${await note.textContent()}"`);
      }
      const link = note.locator('a.tlgr', { hasText: 'Open raw' });
      if (await link.count() !== 1) {
        throw new Error('the too-large note has no Open raw link');
      }
      const raw = await link.getAttribute('href');
      const status = await page.evaluate(async href => (await fetch(href)).status, raw);
      if (status !== 200) {
        throw new Error(`the raw URL ${raw} answered ${status}`);
      }
    } },
    { name: 'step-didnt-run', hash: stepReview(pausedId, 'report', 'report'), act: async page => {
      await stepReady(page, 'report');
      await page.waitForSelector('.ovw .ovb .empty, .ovw .ovb [class*="empty"]', { timeout: 5000 }).catch(() => undefined);
    } },
    { name: 'step-buddy-fix', hash: scope, grow: false, act: async page => {
      await stepReady(page, 'scope');
      await openBuddy(page);
      const about = await page.locator('.bdo').textContent();
      if (!about.includes('About: the whole step')) {
        throw new Error('the step buddy does not say "About: the whole step"');
      }
      await ensureStepLogged(page);
    } },
    { name: 'step-fix-rerun', hash: scope, grow: false, act: async page => {
      await stepReady(page, 'scope');
      await ensureStepLogged(page);
      await ensureDone(page);
      await page.locator('button[data-review-done]').click();
      await page.waitForSelector('.frp textarea', { timeout: 10000 });
      await page.waitForFunction(() => /## Step/.test(document.querySelector('.frp textarea')?.value ?? ''), undefined, { timeout: WAIT }).catch(async () => { // eslint-disable-line no-undef -- runs in the browser
        throw new Error(`the rerun panel's note has no "## Step" section: ${(await page.locator('.frp textarea').inputValue()).slice(0, 300)}`);
      });
      if (!(await page.locator('.frp textarea').inputValue()).includes(STEP_FIX.fix)) {
        throw new Error('the rerun panel\'s note lacks the step fix');
      }
      await page.waitForSelector('.frp .pv, .frp table', { timeout: 10000 }).catch(() => undefined);
    } },
  ];
}

/** A step's output is shown: the picker marks it, the output pane has loaded, and the buddy is there. */
/**
 * The md viewer reads a list-heavy summary as text: each list item is its bullet and one flowing
 * content element, code inside bold is parsed, and inline code stays inline.
 */
async function mdListsRead(page) {
  /* eslint-disable no-undef -- runs in the browser */
  const facts = await page.evaluate(() => ({
    items: [...document.querySelectorAll('.ovmd .li')].map(li => li.childElementCount),
    boldCode: document.querySelectorAll('.ovmd .li b code').length,
    backticks: [...document.querySelectorAll('.ovmd .ovc')].filter(c => !c.classList.contains('k-code') && c.textContent.includes('`')).length,
    blockCode: [...document.querySelectorAll('.ovmd .ovc:not(.k-code) code')].filter(c => getComputedStyle(c).display !== 'inline').length,
  }));
  /* eslint-enable no-undef */
  if (facts.items.length < 6 || facts.items.some(n => n !== 2)) {
    throw new Error(`the md list items don't read as a bullet and one text (${JSON.stringify(facts.items)})`);
  }
  if (facts.boldCode < 2 || facts.backticks > 0) {
    throw new Error(`code inside bold isn't parsed (${facts.boldCode} code spans in bold, ${facts.backticks} lines with backticks)`);
  }
  if (facts.blockCode > 0) {
    throw new Error(`${facts.blockCode} inline code spans aren't inline`);
  }
}

async function stepReady(page, path) {
  await page.waitForSelector(`.rvm.ovw[data-step="${path}"]`, { timeout: WAIT });
  await page.waitForFunction(() => document.querySelector('.ovw .ovb') !== null && document.querySelector('.ovw .ovb .sk') === null, undefined, { timeout: WAIT }); // eslint-disable-line no-undef -- runs in the browser
  await page.waitForSelector('.bdo, .bdp', { timeout: WAIT });
}

const STEP_COMMENT = 'Name the non-goals here.';

/**
 * A line comment on line 3 of the scope, saved and shown, still there after a reload; and one on
 * line 5 that is edited and then removed.
 */
async function stepComment(page) {
  const saved = page.locator('.ovw .ovcmi', { hasText: STEP_COMMENT });
  if (await saved.count() === 0) {
    await addStepComment(page, 3, STEP_COMMENT);
  }
  await page.reload();
  await stepReady(page, 'scope');
  await saved.first().waitFor({ timeout: 10000 }).catch(() => {
    throw new Error('the line comment is gone after a reload');
  });
  const draft = 'A comment to edit.';
  await addStepComment(page, 5, draft);
  const item = page.locator('.ovw .ovcmi', { hasText: draft });
  await item.locator('button', { hasText: 'edit' }).click();
  await page.locator('.ovw textarea[aria-label="Edit comment"]').fill('An edited comment.');
  await page.locator('.ovw .ovcf button', { hasText: 'Save' }).click();
  const edited = page.locator('.ovw .ovcmi', { hasText: 'An edited comment.' });
  await edited.waitFor({ timeout: 5000 }).catch(() => {
    throw new Error('the edited comment does not show its new text');
  });
  await edited.locator('button', { hasText: 'remove' }).click();
  await edited.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {
    throw new Error('the removed comment still shows');
  });
}

async function addStepComment(page, line, text) {
  await page.locator(`.ovw button.ovnc[data-line="${line}"]`).click();
  await page.locator(`.ovw textarea[aria-label="Comment on line ${line}"]`).fill(text);
  await page.locator('.ovw .ovcf button', { hasText: 'Comment' }).click();
  await page.locator('.ovw .ovcmi', { hasText: text }).first().waitFor({ timeout: 5000 }).catch(() => {
    throw new Error(`the comment on line ${line} does not show after Comment`);
  });
}

/** The step's buddy has a logged fix: it proposes one when asked, and Log fix logs it. */
async function ensureStepLogged(page) {
  await openBuddy(page);
  await idle(page);
  if (await page.locator('.bdc.logged').count() > 0 && await page.locator('.bdc.pending').count() === 0) {
    return;
  }
  if (await page.locator('.bdc.pending').count() === 0) {
    await page.locator('.bdi textarea').fill('Is anything missing from the scope? Propose one fix.');
    await page.locator('.bdi textarea').press('Enter');
    await page.waitForSelector('.bdc.pending', { timeout: WAIT });
    await idle(page);
  }
  await page.locator('.bdc.pending button', { hasText: 'Log fix' }).last().click();
  await page.waitForSelector('.bdc.logged', { timeout: 10000 });
}

/** The buddy has proposed a pipeline fix (its card shows the diff), pending or already answered. */
async function ensurePipelineCard(page) {
  await openBuddy(page);
  await idle(page);
  if (await page.locator('.bdc:has(pre.dfb)').count() > 0) {
    return;
  }
  await page.locator('.bdi textarea').fill('Both slices touch app.service.ts. Could the pipeline have prevented that? Propose a pipeline fix.');
  await page.locator('.bdi textarea').press('Enter');
  await page.waitForSelector('.bdc:has(pre.dfb)', { timeout: WAIT }).catch(() => {
    throw new Error('the buddy shows no pipeline card with a diff');
  });
  await idle(page);
}

/** The pipeline fix is logged. */
async function ensurePipelineLogged(page) {
  await ensurePipelineCard(page);
  const pending = page.locator('.bdc.pending:has(pre.dfb) button', { hasText: 'Log fix' });
  if (await pending.count() > 0) {
    await pending.last().click();
    await page.waitForSelector('.bdc.logged:has(pre.dfb)', { timeout: 10000 });
  }
}

/**
 * The desktop's review flow of one run, PR per PR: the picker, dyffle's
 * page for a PR in the sandboxed frame, PR 2 with only its own files, the Diff view / Classic map
 * toggle, the plain PR, the buddy overlay's layout, the count of the user's dyffle comments in the
 * buddy, a fix card, the Fixes tab with Finish review, and the fix-rerun panel with every PR's fixes
 * and Patch picked. The buddy screens build on each other through the server's state, but each act
 * gets there on its own, so `--only` works for any of them. Against a real buddy (`--url`) the
 * waits are long and the fix card depends on what the agent does.
 */
function reviewScreens(runId, pr = 'app:1', plainPr = 'notes', second = 'app:2') {
  const review = query => `#/run/${runId}/review?${new URLSearchParams(query).toString()}`;
  const screensOf = [
    { name: 'review', hash: review({ pr }), act: page => reviewReady(page, pr) },
    { name: 'review-picker', hash: review({ pr }), act: async page => {
      await reviewReady(page, pr);
      await pickPr(page, second);
      await reviewReady(page, second);
    } },
    { name: 'review-pr2', hash: review({ pr: second }), act: async page => {
      await reviewReady(page, second);
      await ownFilesOnly(page);
    } },
    { name: 'review-classic', hash: review({ pr: second }), act: async page => {
      await reviewReady(page, second);
      await collapseBuddy(page);
      await page.locator('.segb a', { hasText: 'Classic map' }).click();
      await page.waitForFunction(() => /[?&]view=classic/.test(location.hash), undefined, { timeout: 5000 }); // eslint-disable-line no-undef -- runs in the browser
      await reviewReady(page, second, 'classic');
    } },
    { name: 'buddy-layout', hash: review({ pr }), grow: false, act: async page => {
      await reviewReady(page, pr);
      await buddyLayout(page);
    } },
    { name: 'buddy-comments', hash: review({ pr }), grow: false, act: async page => {
      await reviewReady(page, pr);
      await commentOn(page, runId, pr);
      await openBuddy(page);
      await page.waitForSelector('.bdo .bdcm[data-comments="1"]', { timeout: 10000 }).catch(() => {
        throw new Error('the buddy shows no "1 comment" note after a comment was saved in the frame');
      });
    } },
    { name: 'buddy-card', hash: review({ pr }), grow: false, act: async page => {
      await reviewReady(page, pr);
      await ensureCard(page);
    } },
    { name: 'buddy-fixes', hash: review({ pr }), grow: false, act: async page => {
      await reviewReady(page, pr);
      await ensureLogged(page);
      await page.locator('.bdt button', { hasText: 'Fixes' }).click();
    } },
    { name: 'fix-rerun', hash: review({ pr }), grow: false, act: async page => {
      await reviewReady(page, pr);
      if (plainPr !== undefined) {
        await ensureFixIn(page, runId, plainPr);
      }
      await ensureDone(page);
      await page.locator('button[data-review-done]').click();
      await page.waitForSelector('.frp', { timeout: 10000 });
      const preview = page.waitForResponse(r => r.url().includes('/rerun/preview') && r.status() === 200, { timeout: 30000 });
      await page.locator('.frp button.mode', { hasText: 'Patch' }).click();
      await preview;
      await page.waitForSelector('.frp .pv, .frp table', { timeout: 10000 }).catch(() => undefined);
      if (plainPr !== undefined) {
        await fixesOfAllPrs(page, runId);
      }
    } },
  ];
  if (plainPr !== undefined) {
    screensOf.splice(4, 0, { name: 'review-plain', hash: review({ pr: plainPr }), act: page => reviewReady(page, plainPr) });
  }
  return screensOf;
}

/**
 * The review on a phone: the overview, a PR, a step output, the Buddy and Rerun with fixes. The desktop
 * pass ran first, so fixes may be logged already; each act gets to its state on its own.
 */
function phoneReviewScreens(runs) {
  const at = (runId, query = {}) => `#/run/${runId}/review${Object.keys(query).length === 0 ? '' : `?${new URLSearchParams(query).toString()}`}`;
  const list = runId => `/api/runs/${runId}/review`;
  const scope = stepReview(runs.parent, 'scope', 'scope');
  const second = at(runs.parent, { subject: 'app:2' });
  // What fills a sheet or the frame scrolls in there, so the page isn't grown for the screenshot.
  const inPlace = { grow: false, phoneOnly: true };
  return [
    { name: 'review-overview', hash: at(runs.parent), phoneOnly: true, act: page => withoutBuddy(page, async () => {
      await page.waitForFunction(() => !document.querySelector('#lm main').textContent.includes('reading the fixes'), undefined, { timeout: 10000 }); // eslint-disable-line no-undef -- runs in the browser
      const prs = await page.locator('a[data-pr]').evaluateAll(rows => rows.map(row => row.dataset.pr));
      if (prs.join(' ') !== 'app:1 app:2 notes') {
        throw new Error(`the overview lists ${prs.join(' ')}, not the PRs in stack order`);
      }
      if (!/of \d+ viewed/.test(await page.locator('#lm main').textContent())) {
        throw new Error('the overview does not count the outputs viewed');
      }
    }) },
    { name: 'review-overview-patch', hash: at(runs.patch), phoneOnly: true, act: async page => {
      const on = () => page.locator('[aria-label="Review base"] button.on').textContent();
      if (await on() !== 'vs patch branch') {
        throw new Error(`a patched run is shown "${await on()}", not "vs patch branch"`);
      }
      await page.getByRole('button', { name: 'vs main' }).click();
      await page.locator('[aria-label="Review base"] button.on', { hasText: 'vs main' }).waitFor({ timeout: 10000 });
      if (!page.url().includes('base=run')) {
        throw new Error('"vs main" is not in the URL');
      }
    } },
    { name: 'review-overview-running', hash: at(runs.fire), phoneOnly: true, act: async page => {
      await page.locator('h1', { hasText: 'Review so far' }).waitFor({ timeout: 5000 });
      if (!await page.locator('.p-bar button', { hasText: 'Rerun' }).isDisabled()) {
        throw new Error('Rerun with fixes is on while the run runs');
      }
    } },
    { name: 'review-overview-failed', hash: '#/runs', phoneOnly: true, expect: [{ method: 'GET', path: list(runs.parent), status: 500 }], act: async page => {
      await page.route(`**${list(runs.parent)}`, route => route.fulfill({ status: 500, json: { message: 'git show 7be31c9: bad object' } }));
      await go(page, at(runs.parent));
      await page.locator('.p-strip.e', { hasText: 'bad object' }).waitFor({ timeout: 10000 });
      await page.locator('a[data-output="scope/scope"]').waitFor({ timeout: 5000 });
    } },
    { name: 'review-overview-empty', hash: '#/runs', phoneOnly: true, act: async page => {
      await changed(page, `**${list(runs.parent)}`, review => ({ ...review, prs: [] }));
      await changed(page, `**/api/runs/${runs.parent}/steps`, steps => ({ ...steps, entries: [], progress: { viewed: 0, present: 0 } }));
      await go(page, at(runs.parent));
      await page.locator('.p-empty', { hasText: 'Nothing to review' }).waitFor({ timeout: 10000 });
    } },
    { name: 'review-overview-finished', hash: '#/runs', phoneOnly: true, act: async page => {
      const viewed = output => ({ ...output, viewed: true });
      const node = own => ({ ...own, outputs: own.outputs.map(viewed) });
      // The demo's stack runs commands, without outputs, so it isn't listed: an agent's would have a summary per slice.
      const summary = { name: 'summary', type: 'summary', exists: true, size: 812, viewed: true, comments: 0 };
      const stack = {
        type: 'stack', path: 'build', label: 'build', status: 'succeeded',
        slices: SLICES.slices.map(({ id, title }, i) => ({
          key: `0${i + 1}-${id}`, label: `build:0${i + 1}`, title,
          nodes: [{ type: 'node', path: `build/0${i + 1}-${id}/implement`, label: `build:0${i + 1}/implement`, kind: 'agent', status: 'succeeded', outputs: [summary], fixes: 0 }],
        })),
      };
      await changed(page, `**/api/runs/${runs.parent}/fixes`, fixes => ({ ...fixes, prs: fixes.prs.map(pr => ({ ...pr, done: true, fixes: pr.fixes.length > 0 ? pr.fixes : [CANNED_FIX] })) }));
      await changed(page, `**/api/runs/${runs.parent}/steps`, steps => ({
        ...steps,
        progress: { ...steps.progress, viewed: steps.progress.present },
        entries: [...steps.entries.map(node), stack],
      }));
      await go(page, at(runs.parent));
      await page.locator('.p-bar button.go', { hasText: /Rerun with \d+ fixes/ }).waitFor({ timeout: 10000 });
      if (await page.locator('.p-bar a').count() > 0) {
        throw new Error('Continue is still there with everything finished and viewed');
      }
      await page.locator('button.p-row', { hasText: '2 outputs in 2 slices' }).click();
      await page.locator('a[data-output="build/01-auth-api/implement/summary"]').waitFor({ timeout: 5000 });
    } },

    { name: 'review-pr', hash: at(runs.parent), ...inPlace, act: page => withoutBuddy(page, async () => {
      await page.locator('a[data-pr="app:1"]').click();
      await frameRendered(page, 'app:1');
      const box = await page.locator('iframe.rvf').boundingBox();
      if (box.y > 45 || box.width !== 390 || box.height < 844 - 44 - 60) {
        throw new Error(`dyffle's page gets ${JSON.stringify(box)} of the screen`);
      }
      // Finish review isn't the buddy's work either, and the base can change without it.
      await page.waitForTimeout(500);
    }) },
    { name: 'review-pr-frame', hash: second, ...inPlace, act: async page => {
      const frame = await frameRendered(page, 'app:2');
      const mark = '__kept';
      await page.locator('iframe.rvf').evaluate((el, key) => Object.assign(el, { [key]: true }), mark);
      await frame.evaluate(key => Object.assign(window, { [key]: true }), mark); // eslint-disable-line no-undef -- runs in the frame
      const kept = async when => {
        const element = await page.locator('iframe.rvf').evaluate((el, key) => el[key] === true, mark);
        const content = await (await (await page.locator('iframe.rvf').elementHandle()).contentFrame()).evaluate(key => window[key] === true, mark); // eslint-disable-line no-undef -- runs in the frame
        if (!element || !content) {
          throw new Error(`dyffle's page was ${element ? 'loaded again' : 'replaced'} ${when}`);
        }
      };
      await page.getByRole('button', { name: 'More about this PR' }).click();
      await page.waitForSelector('dialog.p-sheet[open]');
      await kept('by opening ⋯');
      await page.getByRole('button', { name: 'Close' }).click();
      await page.waitForSelector('dialog.p-sheet', { state: 'detached' });
      await kept('by closing ⋯');
      await openPhoneBuddy(page);
      await page.getByRole('button', { name: 'Close' }).click();
      await kept('by the Buddy');
      const length = await page.evaluate(() => history.length); // eslint-disable-line no-undef -- runs in the browser
      await page.getByRole('button', { name: 'More about this PR' }).click();
      await page.waitForSelector('dialog.p-sheet[open]');
      await backClosesSheet(page);
      await kept('by back');
      if (await page.evaluate(() => history.length) > length) { // eslint-disable-line no-undef -- runs in the browser
        throw new Error('each sheet adds a history entry');
      }
      // dyffle's own steps (Code to Map) lie under a sheet's: closing one takes none of them, and back walks them first.
      const inFrame = () => page.frames().find(own => own.url().includes('/review-viewer/')).evaluate(() => history.state?.step); // eslint-disable-line no-undef -- runs in the frame
      await page.frames().find(own => own.url().includes('/review-viewer/')).evaluate(() => history.pushState({ step: 'map' }, '')); // eslint-disable-line no-undef -- runs in the frame
      const url = page.url();
      for (const close of [() => page.getByRole('button', { name: 'Close' }).click(), () => backClosesSheet(page)]) {
        await page.getByRole('button', { name: 'More about this PR' }).click();
        await page.waitForSelector('dialog.p-sheet[open]');
        await close();
        await page.waitForTimeout(300);
        if (await inFrame() !== 'map') {
          throw new Error('closing a sheet stepped back in dyffle\'s page');
        }
      }
      await page.evaluate(() => history.back()); // eslint-disable-line no-undef -- runs in the browser
      await page.waitForTimeout(300);
      if (await inFrame() === 'map' || page.url() !== url) {
        throw new Error('back did not walk through dyffle\'s own history first');
      }
      await kept('by dyffle\'s history');
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForTimeout(200);
      await kept('by turning the phone');
      await page.setViewportSize({ width: 390, height: 844 });
    } },
    { name: 'review-pr-next', hash: at(runs.parent, { subject: 'app:1' }), ...inPlace, act: async page => {
      await frameRendered(page, 'app:1');
      if (!await page.getByRole('button', { name: 'Previous PR' }).isDisabled()) {
        throw new Error('there is a PR before the first one: an output?');
      }
      const before = await page.evaluate(() => history.length); // eslint-disable-line no-undef -- runs in the browser
      await page.getByRole('button', { name: 'Next PR' }).click();
      await frameRendered(page, 'app:2');
      if (await page.evaluate(() => history.length) > before) { // eslint-disable-line no-undef -- runs in the browser
        throw new Error('Next PR added a history entry');
      }
      await page.locator('.p-top a[aria-label="Back"]').click();
      await page.locator('a[data-pr="app:2"]').waitFor({ timeout: 5000 });
      await page.locator('a[data-pr="app:2"]').click();
      await frameRendered(page, 'app:2');
    } },
    { name: 'review-pr-classic', hash: second, ...inPlace, act: async page => {
      await frameRendered(page, 'app:2');
      await page.getByRole('button', { name: 'More about this PR' }).click();
      await page.getByRole('button', { name: 'Classic map' }).click();
      await frameRendered(page, 'app:2', 'classic');
      // Picking the view the URL already names loads the page again: dyffle's own link may have left it.
      const element = await page.locator('iframe.rvf').elementHandle();
      await page.getByRole('button', { name: 'More about this PR' }).click();
      await page.getByRole('button', { name: 'Classic map' }).click();
      await element.waitForElementState('hidden', { timeout: 5000 }).catch(() => {
        throw new Error('Classic map, picked again, did not load the frame anew');
      });
      await frameRendered(page, 'app:2', 'classic');
      await page.waitForTimeout(500);
      const inFrame = (await (await page.locator('iframe.rvf').elementHandle()).contentFrame()).url();
      if (inFrame.includes('/diff')) {
        throw new Error(`closing the sheet took the frame back to ${inFrame}`);
      }
    } },
    { name: 'review-pr-more', hash: at(runs.patch, { subject: 'app:2' }), ...inPlace, act: page => withoutBuddy(page, async () => {
      await page.waitForSelector('iframe.rvf', { timeout: WAIT });
      await page.getByRole('button', { name: 'More about this PR' }).click();
      await page.getByRole('button', { name: 'vs main' }).click();
      await page.locator('[aria-label="Review base"] button.on', { hasText: 'vs main' }).waitFor({ timeout: 10000 });
      const finish = page.locator('dialog .p-bar button');
      if (/^Finish/.test(await finish.textContent())) {
        await finish.click();
      }
      await page.locator('dialog .p-bar button', { hasText: 'Review finished' }).waitFor({ timeout: 5000 });
      // The base picked in the sheet is the page's, URL and frame, when it closes; and its entry is gone.
      await page.getByRole('button', { name: 'Close' }).click();
      await page.waitForTimeout(1000);
      const inFrame = (await (await page.locator('iframe.rvf').elementHandle()).contentFrame()).url();
      if (!page.url().includes('base=run') || !inFrame.includes('/run/')) {
        throw new Error(`closing the sheet went back on "vs main": ${page.url()}, frame ${inFrame}`);
      }
      await page.getByRole('button', { name: 'More about this PR' }).click();
      await page.waitForSelector('dialog.p-sheet[open]');
    }) },
    { name: 'review-pr-indexing', hash: '#/runs', ...inPlace, act: async page => {
      await changed(page, `**${list(runs.parent)}`, review => ({
        ...review,
        prs: review.prs.map(({ counts: _counts, ...pr }) => ({ ...pr, checks: { status: 'indexing', progress: { phase: 'base', done: 42, total: 118 } } })),
      }));
      await go(page, second);
      await page.locator('.p-t2', { hasText: 'checks indexing, 42 of 118 files' }).waitFor({ timeout: 10000 });
      await page.getByRole('button', { name: 'More about this PR' }).click();
      await page.waitForSelector('dialog progress', { timeout: 5000 });
      // The list is asked again meanwhile: the frame stays.
      const frame = await page.locator('iframe.rvf').elementHandle();
      await page.waitForResponse(response => response.url().includes(list(runs.parent)), { timeout: 10000 });
      await page.waitForTimeout(200);
      if (!await frame.evaluate(el => el.isConnected)) {
        throw new Error('dyffle\'s page was replaced when the PR list refreshed');
      }
    } },
    { name: 'review-pr-fallback', hash: at(runs.grown, { subject: 'app:3', base: 'parent' }), ...inPlace, act: async page => {
      await page.locator('.p-t2', { hasText: 'new in this run: vs main' }).waitFor({ timeout: WAIT });
      await frameRendered(page, 'app:3');
    } },
    { name: 'review-pr-unchanged', hash: at(runs.rerun, { subject: 'app:2', base: 'parent' }), ...inPlace, act: async page => {
      await page.locator('.p-empty', { hasText: 'No code changes' }).waitFor({ timeout: WAIT });
    } },
    { name: 'review-pr-no-page', hash: '#/runs', ...inPlace, act: async page => {
      await changed(page, `**${list(runs.parent)}`, review => ({ ...review, prs: review.prs.map(({ viewer: _viewer, ...pr }) => pr) }));
      await go(page, second);
      await page.locator('.p-empty', { hasText: 'No dyffle view' }).waitFor({ timeout: WAIT });
    } },

    { name: 'output', hash: scope, phoneOnly: true, act: page => withoutBuddy(page, async () => {
      await outputReady(page, 'scope');
      if (!await page.getByRole('button', { name: 'Previous output' }).isDisabled()) {
        throw new Error('there is an output before the first one');
      }
      await page.getByRole('button', { name: 'Next output' }).click();
      await outputReady(page, 'slice');
      await page.getByRole('button', { name: 'Previous output' }).click();
      await outputReady(page, 'scope');
    }) },
    { name: 'output-comment', hash: scope, ...inPlace, act: page => withoutBuddy(page, async () => {
      await outputReady(page, 'scope');
      const sheet = page.locator('dialog.p-sheet[open]');
      // The line itself is the target, not only its number.
      await page.locator('#L5 + .ovc').click();
      await sheet.locator('textarea').fill('A comment to change.');
      await sheet.getByRole('button', { name: 'Save', exact: true }).click();
      const saved = page.locator('.p-cmt', { hasText: 'A comment to change.' });
      await saved.waitFor({ timeout: 5000 });
      await saved.click();
      await sheet.locator('textarea').fill('A changed comment.');
      await sheet.getByRole('button', { name: 'Save', exact: true }).click();
      await page.locator('.p-cmt', { hasText: 'A changed comment.' }).click();
      await sheet.getByRole('button', { name: 'Remove' }).click();
      await page.locator('.p-cmt', { hasText: 'A changed comment.' }).waitFor({ state: 'detached', timeout: 5000 });
      // Closed without saving, the text is there the next time, on its own line only.
      const typed = async () => sheet.locator('textarea').inputValue();
      for (const close of [() => page.keyboard.press('Escape'), () => page.getByRole('button', { name: 'Close' }).click(), () => backClosesSheet(page)]) {
        await page.locator('#L5').click();
        await sheet.locator('textarea').fill('A saved comment would be gone from here.');
        await close();
        await page.waitForSelector('dialog.p-sheet', { state: 'detached', timeout: 5000 });
      }
      await page.locator('#L3').click();
      if (await typed() !== '') {
        throw new Error('the text typed on line 5 shows on line 3');
      }
      await page.getByRole('button', { name: 'Close' }).click();
      await page.locator('#L5').click();
      if (await typed() !== 'A saved comment would be gone from here.') {
        throw new Error(`the closed comment sheet kept "${await typed()}"`);
      }
      await sheet.getByRole('button', { name: 'Save', exact: true }).click();
      const kept = page.locator('.p-cmt', { hasText: 'A saved comment would be gone from here.' });
      await kept.waitFor({ timeout: 5000 });
      await page.locator('#L5').click();
      if (await typed() !== '') {
        throw new Error('a saved comment is still a draft');
      }
      await page.getByRole('button', { name: 'Close' }).click();
      await kept.click();
      await sheet.getByRole('button', { name: 'Remove' }).click();
      await kept.waitFor({ state: 'detached', timeout: 5000 });
      await page.locator('#L3').click();
      await sheet.locator('textarea').fill('Name what is out of scope.');
    }) },
    { name: 'output-ask', hash: stepReview(runs.parent, 'report', 'report'), ...inPlace, act: async page => {
      await outputReady(page, 'report');
      const starts = buddyStarts(page);
      const comment = `Is this still true? ${Date.now()}`;
      await page.locator('.ovnc').first().click();
      await page.locator('dialog textarea').fill(comment);
      await page.getByRole('button', { name: 'Save and ask buddy' }).click();
      await page.locator('.p-chat .bdm.u', { hasText: comment }).waitFor({ timeout: 10000 });
      if (starts() > 0) {
        throw new Error('the buddy was started next to the message: its greeting would refuse it');
      }
      await phoneIdle(page);
    } },
    { name: 'output-viewed', hash: scope, phoneOnly: true, act: async page => {
      await outputReady(page, 'scope');
      const toggle = page.locator('.p-bar button[aria-pressed]');
      if (await toggle.getAttribute('aria-pressed') === 'true') {
        await toggle.click();
      }
      await page.getByRole('button', { name: 'Mark viewed' }).click();
      await page.getByRole('button', { name: '✓ Viewed' }).waitFor({ timeout: 5000 });
      await page.locator('.p-top a[aria-label="Back"]').click();
      await page.locator('a[data-output="scope/scope"] .p-vw').waitFor({ timeout: 5000 });
    } },
    { name: 'output-making', hash: scope, phoneOnly: true, act: async page => {
      await outputReady(page, 'scope');
      await page.getByRole('tab', { name: 'How it was made' }).click();
      await page.waitForSelector('.p-out .ovm section', { timeout: 10000 });
    } },
    { name: 'output-slices', hash: stepReview(runs.parent, 'slice', 'slices'), phoneOnly: true, act: async page => {
      await outputReady(page, 'slice');
      await page.waitForSelector('.p-out .ovs[data-slice]', { timeout: 5000 });
    } },
    { name: 'output-table', hash: '#/runs', phoneOnly: true, act: async page => {
      const row = cells => `| ${cells.join(' | ')} |`;
      const table = [row(['Endpoint', 'Method', 'Before', 'After', 'Notes']), row(['---', '---', '---', '---', '---']), row(['/sessions/{id}/devices', 'DELETE', 'signs out everywhere', 'signs out one device', 'needs a migration'])];
      await changed(page, `**/api/runs/${runs.parent}/nodes/scope/output/scope`, output => ({ ...output, text: ['# Scope', '', ...table, '', `A path that never breaks: ${'packages/ui/src/browser/'.repeat(6)}`].join('\n') }));
      await go(page, scope);
      await outputReady(page, 'scope');
      const over = await page.locator('.p-table').evaluate(box => box.scrollWidth - box.clientWidth);
      if (over <= 0) {
        throw new Error('a table of five columns is squeezed into the phone instead of scrolling');
      }
    } },
    { name: 'output-too-large', hash: stepReview(runs.large, 'dump', 'dump'), phoneOnly: true, act: async page => {
      await outputReady(page, 'dump');
      await page.locator('[data-too-large] a', { hasText: 'Open raw' }).waitFor({ timeout: 5000 });
      if (!await page.getByRole('button', { name: 'Mark viewed' }).isDisabled()) {
        throw new Error('an output too large to show can be marked viewed');
      }
    } },
    { name: 'output-missing', hash: '#/runs', phoneOnly: true, act: async page => {
      const gone = entry => entry.path === 'scope' ? { ...entry, outputs: entry.outputs.map(({ hash: _hash, size: _size, ...output }) => ({ ...output, exists: false, viewed: false })) } : entry;
      await changed(page, `**/api/runs/${runs.parent}/steps`, steps => ({ ...steps, entries: steps.entries.map(gone) }));
      await go(page, scope);
      await page.locator('.p-out', { hasText: 'Output missing' }).waitFor({ timeout: 10000 });
    } },
    { name: 'output-didnt-run', hash: stepReview(runs.paused, 'report', 'report'), phoneOnly: true, act: async page => {
      await page.locator('.p-out', { hasText: 'Step didn\'t run' }).waitFor({ timeout: 10000 });
    } },

    { name: 'buddy-chat', hash: second, ...inPlace, act: async page => {
      await openPhoneBuddy(page);
      const field = page.locator('.p-send textarea');
      if (await page.locator('.p-send button').textContent() !== 'Hold') {
        throw new Error('the composer offers no microphone while it is empty');
      }
      await field.fill('What does an empty input do?');
      await field.press('Enter');
      if (!(await field.inputValue()).endsWith('\n')) {
        throw new Error('Enter sent the message instead of making a new line');
      }
      await phoneAsk(page, 'What does an empty input do? Propose one fix.');
    } },
    { name: 'buddy-edit-fix', hash: second, ...inPlace, act: async page => {
      await openPhoneBuddy(page);
      const log = page.locator('.bdc.pending button', { hasText: 'Log fix' });
      if (await log.count() > 0) {
        await log.last().click();
        await page.waitForSelector('.bdc.logged', { timeout: 10000 });
      }
      await page.getByRole('tab', { name: /Fixes/ }).click();
      if (await page.locator('.bdfx').count() === 0) {
        throw new Error('no fix is logged in the second PR');
      }
      await page.locator('.bdfx button', { hasText: 'edit' }).first().click();
      await page.locator('.bded textarea').first().fill('An empty input passes through unnoticed.');
      await page.locator('.bded button', { hasText: 'Save' }).click();
      await page.locator('.bdfx', { hasText: 'passes through unnoticed' }).first().waitFor({ timeout: 5000 });
      // An edit and a message that aren't saved or sent survive closing the sheet and another PR.
      await page.locator('.bdfx button', { hasText: 'edit' }).first().click();
      await page.locator('.bded textarea').first().fill('Half an edit');
      await page.getByRole('tab', { name: 'Chat' }).click();
      await page.locator('.p-send textarea').fill('Half a message');
      await page.getByRole('button', { name: 'Close' }).click();
      await page.getByRole('button', { name: 'Previous PR' }).click();
      await openPhoneBuddy(page);
      if (await page.locator('.p-send textarea').inputValue() !== '') {
        throw new Error('the message typed in one PR shows in another');
      }
      await page.getByRole('button', { name: 'Close' }).click();
      await page.getByRole('button', { name: 'Next PR' }).click();
      await openPhoneBuddy(page);
      if (await page.locator('.p-send textarea').inputValue() !== 'Half a message') {
        throw new Error('the unsent message is gone');
      }
      await page.getByRole('tab', { name: /Fixes/ }).click();
      if (await page.locator('.bded textarea').first().inputValue() !== 'Half an edit') {
        throw new Error('the unsaved edit of a fix is gone');
      }
    } },
    // In the PR the desktop logged it in: the same change from two PRs can't be applied twice.
    { name: 'buddy-pipeline', hash: at(runs.rerun, { subject: 'app:1' }), ...inPlace, act: async page => {
      await openPhoneBuddy(page);
      if (await page.locator('.bdc:has(pre.dfb)').count() === 0) {
        await phoneAsk(page, 'Could the pipeline have prevented this?');
      }
      const card = page.locator('.bdc.pending:has(pre.dfb) button', { hasText: 'Log fix' });
      if (await card.count() > 0) {
        await card.last().click();
        await page.waitForSelector('.bdc.logged:has(pre.dfb)', { timeout: 10000 });
      }
      await page.getByRole('tab', { name: /Fixes/ }).click();
      await page.locator('.bdsh', { hasText: 'Pipeline fixes' }).waitFor({ timeout: 5000 });
    } },
    { name: 'buddy-voice', hash: second, ...inPlace, act: async page => {
      // Headless Chromium has no microphone: a tone stands in for one.
      await page.addInitScript(() => {
        /* eslint-disable no-undef -- runs in the browser */
        navigator.mediaDevices.getUserMedia = async () => {
          const audio = new AudioContext();
          const tone = audio.createOscillator();
          const out = audio.createMediaStreamDestination();
          tone.connect(out);
          tone.start();
          return out.stream;
        };
        /* eslint-enable no-undef */
      });
      await page.reload();
      await openPhoneBuddy(page);
      await page.getByRole('button', { name: 'Voice settings' }).click();
      await page.getByRole('button', { name: 'Hands-free' }).click();
      await page.locator('.p-mic', { hasText: 'Start' }).waitFor({ timeout: 5000 });
      await page.locator('.p-bdt').getByRole('button', { name: 'Hold to talk' }).click();
      const mic = page.locator('.p-mic');
      const box = await mic.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.getByRole('button', { name: 'Release to send' }).waitFor({ timeout: 5000 });
      await page.locator('.p-send .bdlv').waitFor({ timeout: 5000 });
      if (await page.evaluate(() => getSelection().toString()) !== '') { // eslint-disable-line no-undef -- runs in the browser
        throw new Error('holding the microphone selected text');
      }
    } },
    { name: 'buddy-no-voice', hash: second, ...inPlace, act: async page => {
      // As over plain http on the LAN.
      await page.addInitScript(() => Object.defineProperty(window, 'isSecureContext', { value: false })); // eslint-disable-line no-undef -- runs in the browser
      await page.reload();
      await openPhoneBuddy(page);
      await page.locator('[data-no-voice]', { hasText: 'https or localhost' }).waitFor({ timeout: 5000 });
      if (await page.locator('.p-mic').count() > 0 || await page.locator('.p-send button', { hasText: 'Send' }).count() !== 1) {
        throw new Error('without a microphone the composer should offer Send');
      }
    } },

    { name: 'rerun-sheet', hash: at(runs.parent), ...inPlace, act: async page => {
      await ensureFixIn(page, runs.parent, 'notes');
      await page.reload();
      await page.locator('.p-bar button', { hasText: 'Rerun' }).click();
      const sheet = page.locator('dialog.p-sheet[open]');
      await sheet.locator('[data-extra-context]', { hasText: /\d+ fix(es)? from/ }).waitFor({ timeout: WAIT });
      if (await sheet.locator('.mode.on').count() > 0 || !await sheet.getByRole('button', { name: 'Pick a mode' }).isDisabled()) {
        throw new Error('a mode is preselected');
      }
      await sheet.locator('[data-extra-context] button').click();
      if (!/Fix|fix/.test(await sheet.locator('[data-extra-context] textarea').inputValue())) {
        throw new Error('the extra context holds no fix');
      }
      await sheet.locator('button.mode', { hasText: 'Patch' }).click();
      await sheet.locator('.pv').waitFor({ timeout: 10000 });
      await sheet.locator('.p-bar button', { hasText: /^Patch from/ }).waitFor({ timeout: 5000 });
      if (await sheet.locator('.cli').count() > 0) {
        throw new Error('the phone shows a command line');
      }
      // Closing the sheet loses nothing of it.
      await sheet.locator('[data-extra-context] textarea').fill('Only the first fix, please.');
      await sheet.getByLabel('From').selectOption('slice');
      await page.getByRole('button', { name: 'Close' }).click();
      await page.waitForSelector('dialog.p-sheet', { state: 'detached', timeout: 5000 });
      await page.locator('.p-bar button', { hasText: 'Rerun' }).click();
      await sheet.locator('.p-bar button', { hasText: 'Patch from slice' }).waitFor({ timeout: 5000 });
      await sheet.locator('[data-extra-context]', { hasText: 'edited' }).waitFor({ timeout: 5000 });
      await sheet.locator('[data-extra-context] button').click();
      const note = await sheet.locator('[data-extra-context] textarea').inputValue();
      if (note !== 'Only the first fix, please.') {
        throw new Error(`the closed rerun sheet kept "${note}"`);
      }
    } },
    { name: 'rerun-sheet-pipeline', hash: at(runs.rerun), ...inPlace, act: async page => {
      await page.locator('.p-bar button', { hasText: 'Rerun' }).click();
      const sheet = page.locator('dialog.p-sheet[open]');
      const suggested = sheet.locator('[data-suggested-pipeline] button');
      await suggested.waitFor({ timeout: WAIT });
      if (!await sheet.locator('button.mode', { hasText: 'Patch' }).isDisabled() || await sheet.locator('[data-patch-blocked]').count() === 0) {
        throw new Error('Patch is not off, with its reason, for a pipeline change');
      }
      await suggested.click();
      await sheet.locator('[data-suggested-pipeline] pre.dfb').waitFor({ timeout: 5000 });
    } },
  ];
}

/** A fix for the overview's counts only. */
const CANNED_FIX = { id: 'f1', pr: 'app:1', repo: 'app', problem: 'x', fix: 'y', priority: 'must', steps: [], createdAt: '', updatedAt: '' };

/** Opens another route of the app without loading it again, so routes set up before stay in force. */
async function go(page, hash) {
  await page.evaluate(to => {
    location.hash = to; // eslint-disable-line no-undef -- runs in the browser
  }, hash);
}

/** Answers a JSON request with the server's own answer, changed. */
async function changed(page, pattern, change) {
  await page.route(pattern, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: change(await response.json()) });
  });
}

/** Counts the buddies started from here on: each start of a new subject costs an agent turn. */
function buddyStarts(page) {
  let starts = 0;
  page.on('request', request => {
    starts += request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/buddy/start') ? 1 : 0;
  });
  return () => starts;
}

/** Runs an act that must not start a buddy: on a phone only its sheet does. */
async function withoutBuddy(page, act) {
  const starts = buddyStarts(page);
  await act();
  if (starts() > 0) {
    throw new Error(`a buddy was started (${starts()} times POST …/buddy/start) without opening its sheet`);
  }
}

/** The PR's page is in the frame, rendered; answers the frame. */
async function frameRendered(page, pr, view = 'diff') {
  const frame = await viewerFrame(page, pr, view);
  await viewerRendered(frame, pr, view);
  return frame;
}

async function outputReady(page, path) {
  await page.waitForSelector(`.p-out[data-step="${path}"]`, { timeout: WAIT });
  await page.waitForSelector('.p-out .sk', { state: 'detached', timeout: WAIT });
}

/** The Buddy's sheet is open, on its chat, and its greeting (if any) is over. */
async function openPhoneBuddy(page) {
  await page.locator('.p-bar button', { hasText: 'Buddy' }).click();
  await page.locator('dialog.p-sheet[open] .bdm.b').first().waitFor({ timeout: WAIT });
  await page.getByRole('tab', { name: 'Chat' }).click();
  await phoneIdle(page);
}

/** The browser's back, the phone's back gesture: it closes the open sheet and stays on the screen. */
async function backClosesSheet(page) {
  const before = page.url();
  await page.evaluate(() => history.back()); // eslint-disable-line no-undef -- runs in the browser
  await page.waitForSelector('dialog.p-sheet', { state: 'detached', timeout: 5000 }).catch(() => {
    throw new Error('back did not close the sheet');
  });
  if (page.url() !== before) {
    throw new Error(`back closed the sheet and went on to ${page.url()}`);
  }
}

async function phoneIdle(page) {
  await page.waitForSelector('dialog .p-is:is([data-phase=idle], [data-phase=error])', { timeout: WAIT });
}

/** Sends a message with Send and waits for the fix card it leads to. */
async function phoneAsk(page, text) {
  const cards = await page.locator('.bdc').count();
  await page.locator('.p-send textarea').fill(text);
  await page.locator('.p-send button', { hasText: 'Send' }).click();
  await page.waitForFunction(before => document.querySelectorAll('.bdc').length > before, cards, { timeout: WAIT }).catch(() => { // eslint-disable-line no-undef -- runs in the browser
    throw new Error('the buddy proposed no fix');
  });
  await phoneIdle(page);
}

const WAIT = remote ? 240000 : 30000;

/** The frame of dyffle's page for the PR shown, once it is there. */
async function viewerFrame(page, pr, view = 'diff') {
  const frame = page.locator('iframe.rvf');
  await frame.waitFor({ timeout: WAIT });
  // The viewer path ends `<pr>/<base>/` (the map) or `<pr>/<base>/diff`, the base it was made for.
  const tails = ['run', 'parent'].map(base => `/${encodeURIComponent(pr)}/${base}/${view === 'diff' ? 'diff' : ''}`);
  // eslint-disable-next-line no-undef -- runs in the browser
  await page.waitForFunction(ends => ends.some(end => document.querySelector('iframe.rvf')?.getAttribute('src')?.endsWith(end) === true), tails, { timeout: 10000 }).catch(async () => {
    throw new Error(`the frame shows ${await frame.getAttribute('src')}, not the ${view} page of ${pr}`);
  });
  const handle = await frame.elementHandle();
  const content = await handle.contentFrame();
  if (content === null) {
    throw new Error('the dyffle frame has no document');
  }
  return content;
}

/**
 * The review of `pr` is loaded: the picker marks it, dyffle's page has rendered inside the frame
 * (the diff view's files or the map's folders, not their skeletons), and the buddy has greeted.
 */
async function reviewReady(page, pr, view = 'diff') {
  await page.waitForSelector(`.rvk .rvki.on[data-pr="${pr}"]`, { state: 'attached', timeout: WAIT });
  await viewerRendered(await viewerFrame(page, pr, view), pr, view);
  await page.waitForSelector('.bdo .bdm.b, .bdp', { timeout: WAIT });
}

/** dyffle's page has rendered in its frame: the diff view's files or the map's folders, not their skeletons. */
async function viewerRendered(frame, pr, view) {
  // Rendered, or failed: dyffle's pages say so in `#pin .empty` (the map) or an error banner (the diff view).
  /* eslint-disable no-undef -- runs in the frame */
  const state = await frame.waitForFunction(diff => {
    const failure = diff ? document.querySelector('#banner.err') : [...document.querySelectorAll('#pin .empty')].find(el => /Could not load/.test(el.textContent ?? ''));
    if (failure) {
      return `failed: ${failure.textContent?.trim()}`;
    }
    const shown = diff ? document.querySelector('.dv-file[data-path]') !== null : document.querySelector('#pin > *') !== null && document.querySelector('.sk') === null;
    return shown ? 'ok' : false;
  }, view === 'diff', { timeout: WAIT }).then(handle => handle.jsonValue(), () => {
    throw new Error(`dyffle's ${view} page of ${pr} did not render in the frame`);
  });
  /* eslint-enable no-undef */
  if (state !== 'ok') {
    throw new Error(`dyffle's ${view} page of ${pr} ${state}`);
  }
}

/** Picks a PR in the picker's list. */
async function pickPr(page, pr) {
  await page.locator(`.rvk .rvki[data-pr="${pr}"]`).click();
  await page.waitForFunction(id => new URLSearchParams(location.hash.split('?')[1] ?? '').get('subject') === id, pr, { timeout: 5000 }); // eslint-disable-line no-undef -- runs in the browser
}

/** PR 2 is compared with PR 1's head: its frame lists its own slice's files, not PR 1's. */
async function ownFilesOnly(page) {
  const frame = await viewerFrame(page, 'app:2');
  // eslint-disable-next-line no-undef -- runs in the frame
  const paths = await frame.evaluate(() => [...new Set([...document.querySelectorAll('.dv-file[data-path]')].map(el => el.getAttribute('data-path')))].sort());
  const own = `src/${SLICES.slices[1].id}/${SLICES.slices[1].id}.service.ts`;
  const earlier = `src/${SLICES.slices[0].id}/`;
  if (!paths.includes(own) || paths.some(path => path.startsWith(earlier))) {
    throw new Error(`PR 2's frame lists ${paths.join(', ')}: it should hold ${own} and nothing of PR 1`);
  }
}

/** One line comment on `pr`, saved as dyffle's page saves it (PUT review.json in the viewer folder). */
async function commentOn(page, runId, pr) {
  const src = await page.locator('iframe.rvf').getAttribute('src');
  const folder = new URL(src.slice(0, src.lastIndexOf('/') + 1), page.url());
  const file = `src/${SLICES.slices[0].id}/${SLICES.slices[0].id}.service.ts`;
  const body = { body: '', viewed: {}, comments: [{ id: 'check-1', path: file, line: 6, side: 'RIGHT', body: 'Should this trim at all?' }] };
  const response = await fetch(new URL('review.json?key=live&client=check', folder), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (response.status !== 204) {
    throw new Error(`saving a comment on ${pr} of ${runId}: HTTP ${response.status} ${await response.text()}`);
  }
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
 * it opens with the review and floats over it: the review keeps the full width (no gutter), the
 * overlay is a fixed card above it, and Hide collapses it to the pill, which opens it again.
 */
async function buddyLayout(page) {
  const { width, height } = page.viewportSize();
  const narrow = await page.context().newPage();
  await narrow.setViewportSize({ width: 1200, height });
  await narrow.goto(page.url());
  await narrow.waitForSelector('.bdo, .bdp', { timeout: WAIT });
  const open = await narrow.locator('.bdo').count() > 0;
  await narrow.close();
  if (open) {
    throw new Error('at 1200px the buddy should start as the pill');
  }
  await page.waitForSelector('.bdo', { timeout: 5000 }).catch(() => {
    throw new Error(`at ${width}px the buddy should open with the review`);
  });
  /* eslint-disable no-undef -- runs in the browser */
  const layout = await page.evaluate(() => {
    const overlay = document.querySelector('.bdo');
    const review = document.querySelector('.rvx').getBoundingClientRect();
    const style = getComputedStyle(overlay);
    return { position: style.position, shadow: style.boxShadow, reviewRight: review.right, viewport: document.documentElement.clientWidth };
  });
  /* eslint-enable no-undef */
  if (layout.position !== 'fixed' || layout.shadow === 'none') {
    throw new Error(`the buddy should float as a card over the review (position ${layout.position}, shadow ${layout.shadow})`);
  }
  if (layout.reviewRight < layout.viewport - 2) {
    throw new Error(`the review should use the full width under the buddy (right edge ${Math.round(layout.reviewRight)} of ${layout.viewport})`);
  }
  await page.locator('.bdo .bdcol').click();
  await page.waitForSelector('.bdp', { timeout: 5000 }).catch(() => {
    throw new Error('Hide should collapse the buddy to the pill');
  });
  if (await page.locator('.bdo').count() > 0) {
    throw new Error('Hide left the buddy panel open');
  }
  await page.locator('.bdp').click();
  await page.waitForSelector('.bdo', { timeout: 5000 });
}

/** The PR `pr` has at least one logged fix, made through the API (its own buddy, no screen). */
async function ensureFixIn(page, runId, pr) {
  const error = await page.evaluate(async ({ runId, pr, wait }) => {
    const base = `/api/runs/${encodeURIComponent(runId)}/review/${encodeURIComponent(pr)}/buddy`;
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
          throw new Error(`the ${pr} buddy stays ${view.status}`);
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
        return `the ${pr} buddy proposed no fix: ${JSON.stringify(view).slice(0, 600)}`;
      }
      await call('POST', `/proposals/${encodeURIComponent(card.id)}`, { decision: 'log' });
      await call('POST', '/finish');
      return undefined;
    } catch (failure) {
      return failure.message;
    }
  }, { runId, pr, wait: WAIT });
  if (error !== undefined) {
    throw new Error(error);
  }
}

/**
 * The fix-rerun panel carries the fixes of every PR that has some, by its title, in its strip and in
 * the extra context; and it names the PRs whose review is not finished.
 */
async function fixesOfAllPrs(page, runId) {
  // The panel loads every PR's fix list on its own request: wait until it has, or a slow
  // `/fixes` (a busy machine, the extra running run) reads as a missing strip.
  await page.waitForFunction(() => {
    // eslint-disable-next-line no-undef -- runs in the browser
    const panel = document.querySelector('.frp');
    return panel !== null && !panel.textContent.includes('Loading the fix lists') && (panel.querySelector('[data-fix-repos]') !== null || panel.querySelector('.strip.e') !== null);
  }, undefined, { timeout: WAIT });
  const all = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}/fixes`)).json(), runId);
  const strip = await page.locator('.frp [data-fix-repos]').textContent({ timeout: 5000 }).catch(() => '');
  const note = await page.locator('.frp textarea').inputValue();
  const missing = all.prs.filter(p => p.fixes.length > 0 && (!strip.includes(p.title) || !note.includes(p.title))).map(p => p.title);
  if (missing.length > 0) {
    throw new Error(`the rerun panel lacks the fixes of ${missing.join(', ')}`);
  }
  const unfinished = all.prs.filter(p => p.done !== true).map(p => p.title);
  const named = await page.locator('.frp [data-unfinished]').textContent({ timeout: 1000 }).catch(() => '');
  const unnamed = unfinished.filter(title => !named.includes(title));
  if (unnamed.length > 0) {
    throw new Error(`the rerun panel does not name the unfinished review of ${unnamed.join(', ')}`);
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

/** The other phone sizes the layout is held to, next to 390 px: small, common, large and on its side. */
const PHONE_SIZES = [{ width: 320, height: 700 }, { width: 360, height: 740 }, { width: 430, height: 932 }, { width: 844, height: 390 }];

/** The screens built for the phone, whose buttons, links and fields are held to 44 px. Add a screen when it gets its phone version. */
const PHONE_REVIEW = [
  'review-overview', 'review-overview-patch', 'review-overview-running', 'review-overview-failed', 'review-overview-empty', 'review-overview-finished',
  'review-pr', 'review-pr-frame', 'review-pr-next', 'review-pr-more', 'review-pr-classic', 'review-pr-indexing', 'review-pr-fallback', 'review-pr-unchanged', 'review-pr-no-page',
  'output', 'output-comment', 'output-ask', 'output-viewed', 'output-making', 'output-slices', 'output-table', 'output-too-large', 'output-missing', 'output-didnt-run',
  'buddy-chat', 'buddy-edit-fix', 'buddy-pipeline', 'buddy-voice', 'buddy-no-voice', 'rerun-sheet', 'rerun-sheet-pipeline',
];
const TAP_SCREENS = new Set([
  'home', 'home-empty', 'runs', 'phone-shell', 'sheet-back', 'new-run', 'new-run-pause-after', 'new-run-base', 'validate', 'rerun-patch', 'rerun-pause-after',
  'run-outputs', 'run-transcript', 'run-logs', 'run-commits', 'run-branches', 'run-slices', 'run-succeeded', 'run-running', 'run-failed', 'run-cancelled', 'run-cancel', 'run-call-failed', 'run-failed-step', 'run-reused',
  ...PHONE_REVIEW,
  'run-slice', 'run-actions', 'run-steps', 'run-tall', 'run-cancelling', 'run-paused', 'run-paused-slice', 'run-pausing', 'run-will-pause', 'run-scrolled', 'run-feature-x',
]);

/**
 * What sticks out sideways. The page itself is held to the viewport's configured width, because a
 * phone's `innerWidth` grows with a page that is too wide. `main` clips or scrolls what is wider
 * than itself, which hides it from the page's width, so its own content width counts too. A box that
 * scrolls sideways on purpose inside it (tabs, chips) is as wide as its parent, so it passes.
 */
async function overflowProblems(page) {
  /* eslint-disable no-undef -- runs in the browser */
  return page.evaluate(width => {
    const found = [];
    const main = document.querySelector('#lm main');
    const sheet = document.querySelector('#lm dialog[open] .p-shb');
    const wider = (what, over) => over > 1 && found.push(`layout: at ${width}px ${what} is ${Math.round(over)}px too wide`);
    wider('the page', document.documentElement.scrollWidth - width);
    if (sheet !== null) {
      wider('the content of the sheet', sheet.scrollWidth - sheet.clientWidth);
    }
    if (main !== null) {
      wider('the content of main', main.scrollWidth - main.clientWidth);
      if (found.length > 0) {
        const edge = main.getBoundingClientRect().left + main.clientWidth;
        const outside = [...main.querySelectorAll('*')].filter(el => el.getBoundingClientRect().right > edge + 1);
        const names = outside.map(el => `${el.tagName.toLowerCase()}${typeof el.className === 'string' && el.className !== '' ? `.${el.className.trim().replace(/\s+/g, '.')}` : ''}`);
        found.push(`layout: outside it: ${[...new Set(names)].slice(0, 6).join(', ')}`);
      }
    }
    return found;
  }, page.viewportSize().width);
  /* eslint-enable no-undef */
}

/** What is too small to tap: a button, link or field under 44 px high (a checkbox counts with its label), a line of an output under 28 px. */
async function tapProblems(page) {
  /* eslint-disable no-undef -- runs in the browser */
  return page.evaluate(() => [...document.querySelectorAll('#lm :is(a, button, select, summary, textarea, input:not([type=file]))')]
    .map(el => el.matches('input[type=checkbox], input[type=radio]') ? el.closest('label') ?? el : el)
    .filter(el => el.checkVisibility() && el.getBoundingClientRect().height < (el.matches('.ovno, .ovj summary') ? 27.5 : 43.5))
    .map(el => `taps: ${el.tagName.toLowerCase()}.${el.className} "${(el.textContent ?? '').trim().slice(0, 30)}" is ${Math.round(el.getBoundingClientRect().height)}px high`));
  /* eslint-enable no-undef */
}

/** The phone's own rules: the tap targets of the screens built for it, and (in one theme) no overflow at its other sizes. */
async function phoneProblems(page, name, viewport, sizes) {
  const found = TAP_SCREENS.has(name) ? await tapProblems(page) : [];
  if (sizes) {
    for (const size of PHONE_SIZES) {
      await page.setViewportSize(size);
      await page.waitForTimeout(150);
      found.push(...await overflowProblems(page));
    }
    await page.setViewportSize(viewport);
    await page.waitForTimeout(150);
  }
  return found;
}

async function shoot(url, list) {
  const browser = await chromium.launch();
  const problems = [];
  try {
    for (const vp of VIEWPORTS) {
      // A real buddy is slow and costs: one theme is enough.
      for (const theme of remote !== undefined ? THEMES.slice(0, 1) : THEMES) {
        const context = await browser.newContext({ ...vp, name: undefined, colorScheme: theme.name });
        // Init scripts run in every frame; dyffle's sandboxed frame has no storage, so only the app's.
        // eslint-disable-next-line no-undef -- runs in the browser
        await context.addInitScript(stored => window === window.top && localStorage.setItem('limnos.theme', stored), theme.stored);
        for (const screen of list.filter(s => (only === undefined || only.split(',').includes(s.name)) && (vp.name === 'phone' ? s.desktopOnly !== true : s.phoneOnly !== true))) {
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
            // An open event stream is aborted when the page closes, and the tab's one stream
            // (`/api/stream`) is closed on purpose whenever its topics change: not failures. Nor is a
            // dyffle page left while it still loads, for the next PR or its other view.
            if (!(reason.includes('ERR_ABORTED') && /\/events|\/api\/stream\?|\/review-viewer\//.test(request.url()))) {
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
            found.push(...await overflowProblems(page));
            if (vp.name === 'phone') {
              found.push(...await phoneProblems(page, screen.name, vp.viewport, theme === THEMES[0]));
            }
          } catch (error) {
            found.push(`check: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
          }
          if (screen.grow !== false && !screen.viewportOnly) {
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

/**
 * The UI installs as an app: on home, the manifest loads with its name and icons, every icon (and
 * the favicon links) resolves as an image, the service worker registers and takes control, and with
 * it in control `/api` is still answered by the network, never by the worker. No console errors.
 */
async function checkInstallable(url) {
  const browser = await chromium.launch();
  const found = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('console', msg => msg.type() === 'error' && found.push(`console: ${msg.text()}`));
    page.on('pageerror', error => found.push(`page error: ${error.message}`));
    await page.goto(`${url}#/`);
    await page.waitForSelector('.home', { timeout: 10000 });
    /* eslint-disable no-undef -- runs in the browser */
    const manifest = await page.evaluate(async () => {
      const link = document.querySelector('link[rel="manifest"]');
      if (link === null) {
        return { error: 'index.html links no manifest' };
      }
      const response = await fetch(link.href);
      return { type: response.headers.get('content-type'), base: response.url, body: await response.json() };
    });
    if (manifest.error !== undefined) {
      throw new Error(manifest.error);
    }
    if (!manifest.type?.startsWith('application/manifest+json')) {
      found.push(`manifest: served as ${manifest.type}`);
    }
    if (manifest.body.short_name !== 'Limnos' || manifest.body.display !== 'standalone' || !manifest.body.name?.includes('The Divine Forge')) {
      found.push(`manifest: unexpected ${JSON.stringify({ name: manifest.body.name, short_name: manifest.body.short_name, display: manifest.body.display })}`);
    }
    const linked = await page.evaluate(() => [...document.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')].map(link => link.href));
    /* eslint-enable no-undef */
    const icons = [...manifest.body.icons.map(icon => new URL(icon.src, manifest.base).href), ...linked];
    if (!manifest.body.icons.some(icon => icon.purpose === 'maskable')) {
      found.push('manifest: no maskable icon');
    }
    for (const icon of icons) {
      const response = await page.request.get(icon);
      if (!response.ok() || !response.headers()['content-type']?.startsWith('image/')) {
        found.push(`icon: ${icon} answered ${response.status()} ${response.headers()['content-type']}`);
      }
    }
    const scope = await page.evaluate(() => Promise.race([navigator.serviceWorker.ready.then(r => r.scope), new Promise(done => setTimeout(() => done(undefined), 10000))]));
    if (scope !== url) {
      found.push(`service worker: ${scope === undefined ? 'did not register' : `registered with scope ${scope}`}`);
    } else {
      const api = [];
      page.on('response', response => new URL(response.url()).pathname.startsWith('/api/') && api.push(response));
      await page.reload();
      await page.waitForSelector('.home .fcard', { timeout: 10000 });
      if (!await page.evaluate(() => navigator.serviceWorker.controller !== null)) {
        found.push('service worker: does not control the page after a reload');
      }
      if (api.length === 0) {
        found.push('service worker: home made no /api request after the reload');
      }
      for (const response of api.filter(r => r.fromServiceWorker())) {
        found.push(`service worker: answered ${response.url()}`);
      }
    }
    await context.close();
  } catch (error) {
    found.push(`check: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  } finally {
    await browser.close();
  }
  console.log(`${found.length === 0 ? 'ok  ' : 'FAIL'} install-pwa`);
  for (const line of found) {
    console.log(`       ${line}`);
  }
  return found.map(line => `install-pwa: ${line}`);
}

/** The newest modification time of the files under `dir`, skipping test files. */
async function newest(dir) {
  let latest = 0;
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && !entry.name.endsWith('.test.ts')) {
      latest = Math.max(latest, (await stat(join(entry.parentPath, entry.name))).mtimeMs);
    }
  }
  return latest;
}

/** Refuses a build older than its sources, so the check never shoots a stale bundle. */
async function assertFreshBuild() {
  const built = [['engine', 'packages/engine/dist/index.js'], ['ui', 'packages/ui/dist/index.js'], ['ui', 'packages/ui/static/assets/main.js']];
  for (const [pkg, file] of built) {
    const path = join(ROOT, file);
    if (!existsSync(path)) {
      throw new Error(`${file} is missing: run \`npm run build\` first`);
    }
    if ((await stat(path)).mtimeMs < await newest(join(ROOT, 'packages', pkg, 'src'))) {
      throw new Error(`${file} is older than packages/${pkg}/src: run \`npm run build\` first`);
    }
  }
}

// ---- The notch (`--notch`) ----------------------------------------------------------------------
//
// The MacBook notch page (packages/notch) on an in-process ui server that serves its static folder,
// driven through the states it reaches for real: dormant (no runs), one run erupting (a stack, its
// slicer the stub agent), FORGED, CRACKED, three runs in the fire and one more (+1), smouldering
// (runs, none in the fire) and offline (the server stopped). Every run is started through the
// server's own API, so the notch owns it and its ticker shows the agent's messages; every step but
// the stub slicer is a command (`sleep`), so nothing costs. Each state is shot collapsed and
// expanded at 2×, the transparent page laid over a dark and a light menu bar, plus the faked notch
// of a Mac without one. Screenshots go to check-output/notch/.

/** A stack of three slices with short sleeps: long enough to shoot it erupting, short enough to forge. */
const NOTCH_FORGE = `name: notch-forge
description: A stubbed slicer, then a stack of sleeps, for the notch's eruption and FORGED.
inputs:
  scope: { type: file, required: false }
  app: { type: git, base: main }
steps:
  - id: scope
    kind: command
    cwd: output
    git: { commit: none }
    run: sleep 2; echo scoped
  - id: slice
    kind: agent
    prompt: Slice the scope into stackable parts.
    git: { commit: none }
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
          sleep 3
          echo "export const SLICE = '{{slice.id}}';" > {{slice.id}}.ts
      - id: verify
        kind: command
        cwd: app
        git: { commit: none }
        run: sleep 1; test -f {{slice.id}}.ts
  - id: report
    kind: command
    cwd: output
    git: { commit: none }
    run: sleep 1; echo reported
`;

/** Two steps, the second cracks. */
const NOTCH_CRACK = `name: notch-crack
description: A step that cracks, for the notch's CRACKED.
inputs:
  scope: { type: file, required: false }
  app: { type: git, base: main }
steps:
  - id: heat
    kind: command
    cwd: output
    git: { commit: none }
    run: sleep 2; echo hot
  - id: temper
    kind: command
    cwd: output
    git: { commit: none }
    run: sleep 2; echo "the blade cracked in the quench" >&2; exit 1
`;

/** A run that stays in the fire until the check cancels it. */
const NOTCH_LONG = `name: notch-long
description: Long sleeps, to fill the fire.
inputs:
  scope: { type: file, required: false }
  app: { type: git, base: main }
steps:
  - id: smelt
    kind: command
    cwd: output
    git: { commit: none }
    run: sleep 1; echo smelted
  - id: pour
    kind: command
    cwd: output
    git: { commit: none }
    run: sleep 600
  - id: cast
    kind: command
    cwd: output
    git: { commit: none }
    run: echo cast
`;

const NOTCH_SLICES = {
  slices: [
    { id: 'auth-api', title: 'Auth API', description: 'Login and logout.' },
    { id: 'session-store', title: 'Session store', description: 'Keep sessions.', dependsOn: ['auth-api'] },
    { id: 'login-screen', title: 'Login screen', description: 'The form.', dependsOn: ['session-store'] },
  ],
};

/** The notch's stub slicer: a few messages for the ticker, three slices, no cost to speak of. */
const notchSlicer = {
  async execute(invocation, sink) {
    sink.message('assistant', 'Reading the scope to cut it into stackable slices.');
    await new Promise(done => setTimeout(done, 1500));
    sink.message('tool', `Write ${join(invocation.outputDir, 'slices.json')}`);
    for (const file of invocation.outputs) {
      await writeFile(join(invocation.outputDir, file), JSON.stringify(NOTCH_SLICES, null, 2));
    }
    const finalMessage = 'Three slices: auth-api, session-store, login-screen.';
    sink.message('assistant', finalMessage);
    return { ok: true, finalMessage, costUsd: 0.0412, tokens: { input: 1200, output: 340 }, turns: 3, durationMs: 1500 };
  },
};

/** A MacBook Pro's notch, in pt: the shell passes the one it finds, or fakes this one. */
const NOTCH_GEOMETRY = { w: 200, h: 32 };

/** The pages kept open through every state: a backdrop, collapsed or expanded, a real or a faked notch. */
const NOTCH_VIEWS = [
  { name: 'dark-collapsed', backdrop: 'dark', expanded: false, real: true },
  { name: 'dark-expanded', backdrop: 'dark', expanded: true, real: true },
  { name: 'light-collapsed', backdrop: 'light', expanded: false, real: true },
  { name: 'light-expanded', backdrop: 'light', expanded: true, real: true },
  { name: 'fake-collapsed', backdrop: 'dark', expanded: false, real: false },
];

/** The menu bar behind the transparent notch page: what the overlay sits on, as in a3's references. */
function notchBackdrop(png, { backdrop, real }, size) {
  const dark = backdrop === 'dark';
  const width = size.width + 360;
  const { w, h } = NOTCH_GEOMETRY;
  return `<!doctype html><html><head><style>
    html, body { margin: 0; width: ${width}px; height: ${size.height + 24}px; overflow: hidden; font: 600 13px -apple-system, "Helvetica Neue", sans-serif; }
    body { background: ${dark ? 'linear-gradient(135deg, #3a2a22, #151515)' : 'linear-gradient(135deg, #f1e6da, #cfd6df)'}; position: relative; }
    .bar { position: absolute; inset: 0 0 auto 0; height: ${h}px; background: ${dark ? 'rgba(30, 30, 30, .82)' : 'rgba(246, 246, 246, .8)'}; color: ${dark ? '#eee' : '#1d1d1f'}; display: flex; align-items: center; justify-content: space-between; padding: 0 18px; box-sizing: border-box; }
    .bar span { margin-right: 16px; font-weight: 400; } .bar b { margin-right: 16px; }
    .win { position: absolute; left: 40px; right: 40px; top: ${h + 18}px; bottom: -20px; border-radius: 10px; background: ${dark ? '#1e1e1e' : '#fff'}; border: 1px solid ${dark ? '#333' : '#d4d4d4'}; }
    .hw { position: absolute; top: 0; left: ${(width - w) / 2}px; width: ${w}px; height: ${h}px; background: #000; border-radius: 0 0 9px 9px; }
    img { position: absolute; top: 0; left: ${(width - size.width) / 2}px; width: ${size.width}px; height: ${size.height}px; }
  </style></head><body>
    <div class="bar"><div><b>Finder</b><span>File</span><span>Edit</span><span>View</span></div><div>Wed 30 Dec 14:12</div></div>
    <div class="win"></div>
    ${real ? '<div class="hw"></div>' : ''}
    <img src="data:image/png;base64,${png.toString('base64')}">
  </body></html>`;
}

/** The scoping docs the notch's runs are named by; a run started without one shows its pipeline. */
const NOTCH_DOCS = ['Checkout v2.md', 'Auth api.md', 'Billing export.md', 'Search ranking overhaul.md'];

async function setUpNotchProject() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'limnos-check-notch-')));
  await mkdir(join(root, 'pipelines'));
  await writeFile(join(root, 'pipelines/notch-forge.yaml'), NOTCH_FORGE);
  await writeFile(join(root, 'pipelines/notch-crack.yaml'), NOTCH_CRACK);
  await writeFile(join(root, 'pipelines/notch-long.yaml'), NOTCH_LONG);
  await makeRepo(join(root, 'app'), { 'README.md': '# app\n' });
  await mkdir(join(root, 'scope'));
  for (const doc of NOTCH_DOCS) {
    await writeFile(join(root, 'scope', doc), `# ${doc.replace(/\.md$/, '')}\n`);
  }
  return root;
}

/** The ui server in this process with the notch's static folder, as `limnos notch` starts it. */
async function startNotchUi(root, port) {
  const { startUiServer } = await import(join(ROOT, 'packages/ui/dist/index.js'));
  const server = await startUiServer({
    config: { projectRoot: root, runsDir: join(root, 'runs'), overrides: { executors: { agent: notchSlicer } } },
    port,
    open: false,
    extraStaticDirs: [join(ROOT, 'packages/notch/static')],
  });
  return { url: server.url.replace(/\/?$/, '/'), stop: () => server.close() };
}

/** The server's API, as the browser calls it. */
function notchApi(url, root) {
  const call = async (method, path, body) => {
    const response = await fetch(url + path, { method, headers: { 'content-type': 'application/json' }, ...body !== undefined ? { body: JSON.stringify(body) } : {} });
    const json = await response.json();
    if (!response.ok) {
      throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(json)}`);
    }
    return json;
  };
  return {
    start: async (pipeline, doc) => (await call('POST', 'api/runs', {
      pipeline: `pipelines/${pipeline}.yaml`,
      repos: { app: join(root, 'app') },
      ...doc !== undefined ? { inputs: { scope: join(root, 'scope', doc) } } : {},
    })).runId,
    cancel: runId => call('POST', `api/runs/${runId}/cancel`, { force: true }),
    run: runId => call('GET', `api/runs/${runId}`),
  };
}

/** Polls `test` (async) until it holds; fails after `ms`. */
async function until(what, test, ms = 60000) {
  const deadline = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise(done => setTimeout(done, 250));
  }
}

const nodeStatus = (view, path) => view.nodes.find(node => node.path === path)?.status;

async function checkNotch() {
  const bundle = join(ROOT, 'packages/notch/static/notch/notch.js');
  if (!existsSync(bundle) || (await stat(bundle)).mtimeMs < await newest(join(ROOT, 'packages/notch/src'))) {
    throw new Error('packages/notch/static/notch/notch.js is missing or older than its sources: run `npm run build` first');
  }
  const out = join(OUT, 'notch');
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const root = await setUpNotchProject();
  const port = await freePort();
  let ui = await startNotchUi(root, port);
  const api = notchApi(ui.url, root);
  console.log(`project: ${root}\nnotch: ${ui.url}notch.html`);
  const browser = await chromium.launch();
  const long = [];
  const problems = [];
  let offline = false;
  try {
    const { geometryUrl, size } = (() => {
      const { w, h } = NOTCH_GEOMETRY;
      // notchWindowSize: the expanded panel (440 × 176), wider for a wide notch and its ears.
      const width = Math.max(440, w + 2 * 96);
      return { geometryUrl: real => `${ui.url}notch.html?w=${w}&h=${h}&real=${real ? 1 : 0}`, size: { width: width + (width % 2), height: Math.max(176, h + 176 - 37) } };
    })();
    const views = [];
    for (const view of NOTCH_VIEWS) {
      const context = await browser.newContext({ viewport: size, deviceScaleFactor: 2, colorScheme: 'dark' });
      const page = await context.newPage();
      const found = [];
      page.on('console', msg => msg.type() === 'error' && found.push(`${offline ? '(offline) ' : ''}console: ${msg.text()}`));
      page.on('pageerror', error => found.push(`page error: ${error.message}`));
      page.on('requestfailed', request => {
        const reason = request.failure()?.errorText ?? '';
        if (!offline && !(reason.includes('ERR_ABORTED') && /\/api\/stream\?/.test(request.url()))) {
          found.push(`request failed: ${request.method()} ${request.url()} ${reason}`);
        }
      });
      await page.goto(geometryUrl(view.real));
      // eslint-disable-next-line no-undef -- runs in the browser
      await page.waitForFunction(() => typeof window.limnosNotch?.setExpanded === 'function', null, { timeout: 10000 });
      // eslint-disable-next-line no-undef -- runs in the browser
      await page.evaluate(expanded => window.limnosNotch.setExpanded(expanded), view.expanded);
      views.push({ ...view, page, context, found });
    }
    const compositor = await (await browser.newContext({ viewport: { width: size.width + 360, height: size.height + 24 }, deviceScaleFactor: 2 })).newPage();
    const shootState = async (state, waitMs = 1200) => {
      // The expand settles and the 500 ms projection catches up (shorter for a moment of the run-start flare).
      await new Promise(done => setTimeout(done, waitMs));
      await Promise.all(views.map(async view => {
        view.shot = await view.page.screenshot({ omitBackground: true });
      }));
      for (const view of views) {
        await compositor.setContent(notchBackdrop(view.shot, view, size));
        await compositor.screenshot({ path: join(out, `${state}-${view.name}.png`) });
      }
      console.log(`shot ${state}`);
    };

    await shootState('dormant');

    // The run-start flare (IGNITED) of the first run: mid-blast, then at its name ("Checkout v2" is
    // wider than the ear, so it scrolls). Each wait counts from the run's start.
    const forge = await api.start('notch-forge', 'Checkout v2.md');
    const ignitedAt = Date.now();
    await shootState('ignite-blast', 550);
    await shootState('ignite-name', Math.max(0, ignitedAt + 2100 - Date.now()));
    await until('the forge run in its second slice', async () => nodeStatus(await api.run(forge), 'build/02-session-store/implement') === 'running');
    await shootState('erupt-stack');
    await until('the forge run to end', async () => (await api.run(forge)).run.status !== 'running');
    if ((await api.run(forge)).run.status !== 'succeeded') {
      problems.push(`the forge run ended ${(await api.run(forge)).run.status}`);
    }
    await new Promise(done => setTimeout(done, 1000));
    await shootState('forged');

    const crack = await api.start('notch-crack', 'Auth api.md');
    await until('the crack run to end', async () => (await api.run(crack)).run.status !== 'running');
    await new Promise(done => setTimeout(done, 1000));
    await shootState('cracked');

    // Past the banner (10 s), then three runs in the fire and one more.
    await new Promise(done => setTimeout(done, 9000));
    // One of them without a scoping doc, so its pipeline names it.
    for (const doc of ['Billing export.md', undefined, 'Search ranking overhaul.md', 'Checkout v2.md']) {
      long.push(await api.start('notch-long', doc));
    }
    await until('the long runs on their long step', async () => (await Promise.all(long.map(api.run))).every(view => nodeStatus(view, 'pour') === 'running'));
    await new Promise(done => setTimeout(done, 1500));
    await shootState('erupt-3-runs');

    for (const id of long.splice(0)) {
      await api.cancel(id);
    }
    await new Promise(done => setTimeout(done, 11500));
    await shootState('smoulder');

    offline = true;
    await ui.stop();
    ui = undefined;
    await new Promise(done => setTimeout(done, 4000));
    await shootState('offline');

    for (const view of views) {
      problems.push(...view.found.filter(line => !line.startsWith('(offline)')).map(line => `${view.name}: ${line}`));
      const afterStop = view.found.filter(line => line.startsWith('(offline)')).length;
      if (afterStop > 0) {
        console.log(`       ${view.name}: ${afterStop} console error(s) after the server stopped (expected: its stream can't reconnect)`);
      }
      await view.context.close();
    }
  } catch (error) {
    problems.push(`check: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  } finally {
    await browser.close();
    for (const id of long) {
      await api.cancel(id).catch(() => undefined);
    }
    await ui?.stop();
    if (keep) {
      console.log(`kept the project in ${root}`);
    } else {
      await rm(root, { recursive: true, force: true });
    }
  }
  for (const line of problems) {
    console.log(`FAIL ${line}`);
  }
  console.log(`\nscreenshots in ${out}\n${problems.length} problem(s)`);
  process.exitCode = problems.length > 0 ? 1 : 0;
}

async function main() {
  if (args.includes('--notch')) {
    await checkNotch();
    return;
  }
  if (remote === undefined) {
    await assertFreshBuild();
  }
  if (remote !== undefined) {
    if (remote.run === undefined) {
      throw new Error('--url needs --run <id>');
    }
    await rm(OUT, { recursive: true, force: true });
    await mkdir(OUT, { recursive: true });
    const problems = await shoot(remote.url, onDesktop(reviewScreens(remote.run, remote.pr, remote.plain, remote.second)));
    console.log(`\nscreenshots in ${OUT}\n${problems.length} problem(s)`);
    process.exitCode = problems.length > 0 ? 1 : 0;
    return;
  }
  const root = await setUpProject();
  const emptyRoot = await setUpProject({ empty: true });
  let ui;
  let emptyUi;
  let runs;
  try {
    console.log(`project: ${root}`);
    runs = await makeRuns(root);
    console.log(`runs: ${runs.parent} (first), ${runs.rerun} (rerun from build:session-store), ${runs.cracked} (cracked), ${runs.fire} (in the fire)`);
    ui = await startUi(root);
    console.log(`ui: ${ui.url}`);
    emptyUi = await startUi(emptyRoot);
    console.log(`ui without runs: ${emptyUi.url}`);
    await rm(OUT, { recursive: true, force: true });
    await mkdir(OUT, { recursive: true });
    const problems = [...await shoot(ui.url, screens(runs)), ...await shoot(emptyUi.url, EMPTY_SCREENS), ...only === undefined || only === 'install-pwa' ? await checkInstallable(ui.url) : []];
    console.log(`\nscreenshots in ${OUT}`);
    if (problems.length > 0) {
      console.log(`${problems.length} problem(s)`);
      process.exitCode = 1;
    } else {
      console.log('no console errors, page errors, failed requests or overflow');
    }
  } finally {
    await ui?.stop();
    await runs?.stop();
    await emptyUi?.stop();
    if (keep) {
      console.log(`kept the projects in ${root} and ${emptyRoot}`);
    } else {
      await rm(root, { recursive: true, force: true });
      await rm(emptyRoot, { recursive: true, force: true });
    }
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
