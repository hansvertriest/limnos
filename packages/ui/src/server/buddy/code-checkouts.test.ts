import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HeadCheckouts } from './code-checkouts.js';

let repo: string;
const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } }).trim();

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'limnos-checkout-')));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('HeadCheckouts', () => {
  it('checks a commit out once in a detached temp worktree, and removes it on close', async () => {
    const first = git('rev-parse', 'HEAD');
    await writeFile(join(repo, 'a.txt'), 'two\n');
    git('commit', '-q', '-am', 'two');
    const checkouts = new HeadCheckouts();
    const dir = await checkouts.at(repo, first);
    expect(await checkouts.at(repo, first)).toBe(dir);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('one\n');
    expect(git('branch', '--list')).toBe('* main');
    await checkouts.close();
    expect(existsSync(dir)).toBe(false);
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
  });
});
