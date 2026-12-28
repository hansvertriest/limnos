import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HeadCheckouts, KEEP_PER_REPO } from './code-checkouts.js';

let repo: string;
let home: string;
const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } }).trim();

async function commit(text: string): Promise<string> {
  await writeFile(join(repo, 'a.txt'), text);
  git('add', '.');
  git('commit', '-q', '-m', text.trim());
  return git('rev-parse', 'HEAD');
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'limnos-checkout-')));
  repo = join(home, 'repo');
  await mkdir(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await commit('one\n');
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('HeadCheckouts', () => {
  it('checks a commit out at a stable path in a detached worktree, kept across a restart', async () => {
    const first = git('rev-parse', 'HEAD');
    await commit('two\n');
    const checkouts = new HeadCheckouts(join(home, 'checkouts'));
    const dir = await checkouts.at(repo, first);
    expect(dir.startsWith(join(home, 'checkouts', 'repo-'))).toBe(true);
    expect(dir.endsWith(first)).toBe(true);
    expect(await checkouts.at(repo, first)).toBe(dir);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('one\n');
    expect(git('branch', '--list')).toBe('* main');
    await checkouts.close();
    expect(existsSync(dir)).toBe(true);
    // A new server gets the same folder, reused as it is.
    expect(await new HeadCheckouts(join(home, 'checkouts')).at(repo, first)).toBe(dir);
    expect(git('worktree', 'list').split('\n')).toHaveLength(2);
  });

  it('makes a broken checkout again, and keeps only the most recently used heads per repo', async () => {
    const checkouts = new HeadCheckouts(join(home, 'checkouts'));
    const heads = [git('rev-parse', 'HEAD')];
    for (let i = 0; i < KEEP_PER_REPO + 1; i += 1) {
      heads.push(await commit(`c${i}\n`));
    }
    const dirs: string[] = [];
    for (const [i, head] of heads.entries()) {
      dirs.push(await checkouts.at(repo, head));
      await utimes(dirs[i] ?? '', new Date(1000 * (i + 1)), new Date(1000 * (i + 1)));
    }
    expect(dirs.filter(dir => existsSync(dir))).toHaveLength(KEEP_PER_REPO);
    expect(existsSync(dirs[0] ?? '')).toBe(false);
    expect(git('worktree', 'list').split('\n')).toHaveLength(KEEP_PER_REPO + 1);

    const last = dirs.at(-1) ?? '';
    await rm(join(last, '.git'), { force: true });
    expect(await new HeadCheckouts(join(home, 'checkouts')).at(repo, heads.at(-1) ?? '')).toBe(last);
    expect(readFileSync(join(last, 'a.txt'), 'utf8')).toBe(`c${KEEP_PER_REPO}\n`);
  });

  it('sweeps leftover temp checkouts of earlier servers once they are old', async () => {
    const temp = join(home, 'tmp');
    await mkdir(join(temp, 'limnos-buddy-old'), { recursive: true });
    await mkdir(join(temp, 'limnos-review-new'), { recursive: true });
    await mkdir(join(temp, 'other'), { recursive: true });
    await utimes(join(temp, 'limnos-buddy-old'), new Date(0), new Date(0));
    await HeadCheckouts.sweepTemp(60_000, temp);
    expect(existsSync(join(temp, 'limnos-buddy-old'))).toBe(false);
    expect(existsSync(join(temp, 'limnos-review-new'))).toBe(true);
    expect(existsSync(join(temp, 'other'))).toBe(true);
  });
});
