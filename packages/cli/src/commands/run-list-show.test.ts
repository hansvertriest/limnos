// `limnos run`, `list` and `show` against the real engine on throwaway git repos.
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CliApp, EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../cli-app.js';
import { ListCommand } from './list-command.js';
import { RunCommand } from './run-command.js';
import { ShowCommand } from './show-command.js';

const fixture = fileURLToPath(new URL('../../../engine/fixtures/project/pipelines/command-demo.yaml', import.meta.url));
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

async function cli(...argv: string[]): Promise<{ code: number; out: string }> {
  let out = '';
  const app = new CliApp([new RunCommand(), new ListCommand(), new ShowCommand()], { cwd: root, out: t => (out += `${t}\n`), err: t => (out += `${t}\n`) });
  return { code: await app.main(argv), out };
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'limnos-cli-')));
  await repo('a');
  await repo('b');
  await mkdir(join(root, 'pipelines'));
  await copyFile(fixture, join(root, 'pipelines/command-demo.yaml'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('limnos run, list and show', () => {
  it('runs a pipeline with live progress, then lists and shows it', async () => {
    const run = await cli('run', 'pipelines/command-demo.yaml', '--repo', 'a=a', '--repo', 'b=b', '--input', 'note=hey');
    expect(run.code).toBe(EXIT_OK);
    const id = /^run (\S+)/.exec(run.out)?.[1] ?? '';
    expect(id).toMatch(/^\d{8}-\d{4}-[0-9a-f]{3}$/);
    expect(run.out).toContain('  ✓ write-a');
    expect(run.out).toContain(`branch a  limnos/${id}`);
    expect(run.out).toMatch(/↳ b {2}[0-9a-f]{7} {2}limnos\(write-b\)/);
    expect(run.out).toMatch(new RegExp(`✓ run ${id} succeeded`));
    expect(git(join(root, 'a'), 'show', `limnos/${id}/run:note.txt`)).toBe('hey');

    const list = await cli('list');
    expect(list.out).toMatch(new RegExp(`^ID +PIPELINE +STATUS.*\\n${id} +command-demo +succeeded`));
    const json = JSON.parse((await cli('list', '--json', '--limit', '1')).out) as { id: string }[];
    expect(json.map(r => r.id)).toEqual([id]);

    const show = await cli('show', id);
    expect(show.out).toContain(`run ${id}  command-demo  succeeded`);
    expect(show.out).toContain('  ✓ write-a  command  succeeded');
    expect(show.out).toContain(`    limnos/${id}/run @ ${git(join(root, 'b'), 'rev-parse', '--short=7', `limnos/${id}/run`)}`);
    const onlyB = await cli('show', id, '--repo', 'b');
    expect(onlyB.out).not.toContain('commit a ');
    expect(onlyB.out).toContain('commit b ');

    const step = await cli('show', id, '--step', 'list');
    expect(step.out).toContain(`--- files  runs/${id}/steps/list/out/files.txt`);
    expect(step.out).toContain('note.txt');
    const transcript = await cli('show', id, '--step', 'list', '--transcript');
    expect(transcript.out).toContain(`--- stdout\nhi from ${id}`);
    const showJson = JSON.parse((await cli('show', id, '--json')).out) as { run: { id: string }; steps: unknown[]; refs: Record<string, unknown> };
    expect([showJson.run.id, showJson.steps.length, Object.keys(showJson.refs)]).toEqual([id, 4, ['a', 'b']]);
  });

  it('stops after --to and fails clearly on bad requests', async () => {
    const quiet = await cli('run', 'pipelines/command-demo.yaml', '--repo', 'a=a', '--repo', 'b=b', '--to', 'list', '--quiet');
    expect(quiet.code).toBe(EXIT_OK);
    expect(quiet.out.trim().split('\n')).toHaveLength(1);

    const bad = await cli('run', 'pipelines/command-demo.yaml', '--repo', 'a=a', '--to', 'nope');
    expect(bad.code).toBe(EXIT_FAILED);
    expect(bad.out).toContain('FAILED  pipelines/command-demo.yaml  the run was not started');
    expect(bad.out).toContain('repos.b  missing-repo');
    expect((await cli('run', 'pipelines/command-demo.yaml', '--repo', 'a')).code).toBe(EXIT_USAGE);
    expect((await cli('show', 'nope')).code).toBe(EXIT_FAILED);
    expect((await cli('show', 'x', '--transcript')).code).toBe(EXIT_USAGE);
    expect((await cli('list', '--limit', '0')).code).toBe(EXIT_USAGE);
    expect((await cli('list')).out).toContain('command-demo');
  });
});
