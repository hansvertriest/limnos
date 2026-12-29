// `limnos pause`, `limnos resume` and `limnos cancel` against the real engine on throwaway git repos: a run in one
// "terminal" paused from another, then listed, shown and resumed.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CliApp } from './cli-app.js';
import { EXIT_FAILED, EXIT_OK } from './support/command.js';
import { CancelCommand } from './commands/cancel-command.js';
import { ListCommand } from './commands/list-command.js';
import { PauseCommand } from './commands/pause-command.js';
import { RerunCommand } from './commands/rerun-command.js';
import { ResumeCommand } from './commands/resume-command.js';
import { RunCommand } from './commands/run-command.js';
import { ShowCommand } from './commands/show-command.js';

const fixture = fileURLToPath(new URL('../../engine/fixtures/project/pipelines/command-demo.yaml', import.meta.url));
let root: string;

function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}

async function repo(name: string): Promise<void> {
  const path = join(root, name);
  await mkdir(path);
  git(path, 'init', '--quiet', '--initial-branch=main');
  git(path, 'config', 'user.name', 'Test');
  git(path, 'config', 'user.email', 'test@example.com');
  await writeFile(join(path, 'README.md'), name);
  git(path, 'add', '--all');
  git(path, 'commit', '--quiet', '-m', 'initial');
}

/** One CLI invocation, as if typed in its own terminal. */
async function cli(...argv: string[]): Promise<{ code: number; out: string }> {
  let out = '';
  const app = new CliApp([new RunCommand(), new RerunCommand(), new PauseCommand(), new ResumeCommand(), new CancelCommand(), new ListCommand(), new ShowCommand()], {
    cwd: root, out: t => (out += `${t}\n`), err: t => (out += `${t}\n`), interrupts: () => () => undefined,
  });
  return { code: await app.main(argv), out };
}

/** The id of the one run, once its `list` step runs. */
async function whenListing(): Promise<string> {
  for (;;) {
    const ids = await readdir(join(root, 'runs')).catch(() => []);
    for (const id of ids) {
      const status = await readFile(join(root, 'runs', id, 'steps/list/status.json'), 'utf8').catch(() => '');
      if (status.includes('"running"')) {
        return id;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'limnos-cli-pause-')));
  await repo('a');
  await repo('b');
  await mkdir(join(root, 'pipelines'));
  const yaml = await readFile(fixture, 'utf8');
  await writeFile(join(root, 'pipelines/slow.yaml'), yaml
    .replace('name: command-demo', 'name: slow')
    .replace('run: ls {{repos.a.path}} {{repos.b.path}} > files.txt', 'run: sleep 1 && ls {{repos.a.path}} {{repos.b.path}} > files.txt && echo "listed slowly" >> "$LIMNOS_WARNINGS"')
    .replace('run: cp {{steps.list.outputs.files}} listed.txt', 'run: echo "copied late" >> "$LIMNOS_WARNINGS" && cp {{steps.list.outputs.files}} listed.txt'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('limnos pause and resume', () => {
  it('pauses a run from another terminal, lists and shows it paused, and resumes it to the end', async () => {
    const running = cli('run', 'pipelines/slow.yaml', '--repo', 'a=a', '--repo', 'b=b', '--input', 'note=hey');
    const id = await whenListing();
    const pause = await cli('pause', id);
    expect(pause).toMatchObject({ code: EXIT_OK });
    expect(pause.out).toContain(`run ${id}: pausing after the current step`);
    expect((await cli('show', id)).out).toContain('running, pausing');

    const run = await running;
    expect(run.code).toBe(EXIT_OK);
    expect(run.out).toContain('pause requested');
    expect(run.out).toContain(`run ${id} paused before write-b`);
    expect(run.out).toContain(`limnos resume ${id}`);
    expect(run.out).toContain(`limnos rerun ${id} --from write-b`);

    expect((await cli('list')).out).toContain('paused before write-b');
    const show = await cli('show', id);
    expect(show.out).toContain(`run ${id}  slow  paused before write-b`);
    expect(show.out).toContain(`resume with \`limnos resume ${id}\``);
    expect(show.out).toMatch(/write-b {2}command {2}pending/);

    const resume = await cli('resume', id);
    expect(resume.code).toBe(EXIT_OK);
    expect(resume.out).toContain(`run ${id}  resumed from write-b`);
    expect(resume.out).toContain(`✓ run ${id} succeeded`);
    // One step warning from before the pause (in run.json) and one after it, each counted once.
    expect(resume.out).toContain('⚠ 2 step warnings');
    expect((await cli('show', id)).out).toContain(`run ${id}  slow  succeeded`);
  });

  it('withdraws a request with --cancel, so the run finishes', async () => {
    const running = cli('run', 'pipelines/slow.yaml', '--repo', 'a=a', '--repo', 'b=b');
    const id = await whenListing();
    await cli('pause', id);
    const cancel = await cli('pause', id, '--cancel');
    expect(cancel.out).toContain('pause request withdrawn');
    const run = await running;
    expect(run.code).toBe(EXIT_OK);
    expect(run.out).toContain(`✓ run ${id} succeeded`);
  });

  it('cancels a paused run from another terminal: its pending steps are skipped', async () => {
    const running = cli('run', 'pipelines/slow.yaml', '--repo', 'a=a', '--repo', 'b=b');
    const id = await whenListing();
    await cli('pause', id);
    expect((await running).out).toContain(`run ${id} paused before write-b`);
    const cancel = await cli('cancel', id);
    expect(cancel.code).toBe(EXIT_OK);
    expect(cancel.out).toContain(`run ${id}: cancelled`);
    const show = await cli('show', id);
    expect(show.out).toContain('the run was cancelled');
    expect(show.out).toMatch(/write-b {2}command {2}skipped/);
    expect(await cli('cancel', id)).toMatchObject({ code: EXIT_FAILED, out: expect.stringContaining('only a paused run can be cancelled') as unknown });
    expect((await cli('cancel')).out).toContain('usage: limnos cancel <run-id>');
  });

  it('refuses a run that is not running or not paused', async () => {
    const run = await cli('run', 'pipelines/slow.yaml', '--repo', 'a=a', '--repo', 'b=b');
    const id = /^run (\S+)/.exec(run.out)?.[1] ?? '';
    expect(await cli('pause', id)).toEqual({ code: EXIT_FAILED, out: `limnos pause: run ${id} is succeeded; only a running run can be paused\n` });
    expect(await cli('resume', id)).toEqual({ code: EXIT_FAILED, out: `limnos resume: run ${id} is succeeded; only a paused run can be resumed\n` });
    expect((await cli('pause', 'nope')).code).toBe(EXIT_FAILED);
  });
});

describe('limnos run and rerun --pause-after', () => {
  it('names the target in show, list and the progress, then pauses after it', async () => {
    const running = cli('run', 'pipelines/slow.yaml', '--repo', 'a=a', '--repo', 'b=b', '--pause-after', 'write-b');
    const id = await whenListing();
    const show = (await cli('show', id)).out;
    expect(show).toContain(`run ${id}  slow  running, will pause after write-b`);
    expect(show).toContain('will pause after write-b (`limnos pause');
    expect((await cli('list')).out).toContain('running, will pause after write-b');

    const run = await running;
    expect(run.code).toBe(EXIT_OK);
    expect(run.out).toContain('will pause after write-b');
    expect(run.out).toContain(`run ${id} paused before check`);

    // A rerun pauses after its point; a target before it is refused.
    const refused = await cli('rerun', id, '--from', 'write-b', '--pause-after', 'list');
    expect(refused.code).toBe(EXIT_FAILED);
    expect(refused.out).toContain('pauseAfter');
    const preview = await cli('rerun', id, '--from', 'write-b', '--pause-after', 'write-b', '--dry-run');
    expect(preview.out).toContain('will pause after write-b');
    expect(preview.out).toMatch(/write-b {2}command {2}run {2}‖ pauses after/);
    const rerun = await cli('rerun', id, '--from', 'write-b', '--pause-after', 'write-b');
    expect(rerun.code).toBe(EXIT_OK);
    expect(rerun.out).toMatch(/paused before check/);
  });

  it('refuses a target the engine rejects, before a run exists', async () => {
    const run = await cli('run', 'pipelines/slow.yaml', '--repo', 'a=a', '--repo', 'b=b', '--to', 'list', '--pause-after', 'check');
    expect(run.code).toBe(EXIT_FAILED);
    expect(run.out).toContain('pauseAfter');
    expect(await readdir(join(root, 'runs')).catch(() => [])).toEqual([]);
  });

  it('refuses the last step without --to, and a rerun after it, since the run ends there', async () => {
    const run = await cli('run', 'pipelines/slow.yaml', '--repo', 'a=a', '--repo', 'b=b', '--pause-after', 'check');
    expect(run.code).toBe(EXIT_FAILED);
    expect(run.out).toContain('the last step (`check`)');
    expect(await readdir(join(root, 'runs')).catch(() => [])).toEqual([]);

    const done = await cli('run', 'pipelines/slow.yaml', '--repo', 'a=a', '--repo', 'b=b');
    expect(done.code).toBe(EXIT_OK);
    const [id] = await readdir(join(root, 'runs'));
    const rerun = await cli('rerun', id ?? '', '--from', 'write-b', '--pause-after', 'check', '--dry-run');
    expect(rerun.code).toBe(EXIT_FAILED);
    expect(rerun.out).toContain('the last step (`check`)');
  });
});
