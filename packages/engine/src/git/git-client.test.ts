import { realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git, tempRoot } from '../testing/temp-repos.js';
import type { TempRoot } from '../testing/temp-repos.js';
import { GitCli, GitError } from './git-client.js';

let root: TempRoot;
let repo: string;

beforeEach(async () => {
  root = await tempRoot();
  repo = await root.repo('app');
});

afterEach(async () => {
  await root.remove();
});

describe('GitCli', () => {
  it('finds the top level and resolves commits', async () => {
    const client = new GitCli(repo);
    expect(await client.topLevel()).toBe(repo);
    expect(await new GitCli(root.dir).topLevel()).toBeUndefined();
    expect(await client.resolveCommit('main')).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(await client.resolveCommit('nope')).toBeUndefined();
  });

  it('gives a repo and its linked worktree the same common dir', async () => {
    const worktree = join(root.dir, 'linked');
    git(repo, 'worktree', 'add', '-b', 'linked', worktree);
    const common = await new GitCli(repo).commonDir();
    expect(common).toBe(await realpath(join(repo, '.git')));
    expect(await new GitCli(worktree).commonDir()).toBe(common);
  });

  it('adds a worktree on a new branch without touching the source checkout', async () => {
    const client = new GitCli(repo);
    const worktree = join(root.dir, 'wt');
    await client.addWorktree(worktree, 'limnos/x', 'main');
    expect(git(repo, 'branch', '--show-current')).toBe('main');
    expect(git(worktree, 'branch', '--show-current')).toBe('limnos/x');
    expect(await client.branchSha('limnos/x')).toBe(git(repo, 'rev-parse', 'main'));
  });

  it('adds a detached worktree without creating a branch, and prunes worktrees whose folder is gone', async () => {
    const client = new GitCli(repo);
    const worktree = join(root.dir, 'detached');
    const branches = git(repo, 'branch', '--list');
    await client.addWorktree(worktree, undefined, 'main');
    expect(await new GitCli(worktree).currentBranch()).toBeUndefined();
    expect(await new GitCli(worktree).headSha()).toBe(git(repo, 'rev-parse', 'main'));
    expect(git(repo, 'branch', '--list')).toBe(branches);
    await rm(worktree, { recursive: true, force: true });
    await client.pruneWorktrees();
    expect(git(repo, 'worktree', 'list')).not.toContain('detached');
  });

  it('reads the current branch and tells ancestors apart', async () => {
    const client = new GitCli(repo);
    expect(await client.currentBranch()).toBe('main');
    const base = await client.headSha();
    await writeFile(join(repo, 'new.txt'), 'x');
    const next = await client.commitAll('next');
    expect(await client.isAncestor(base, next)).toBe(true);
    expect(await client.isAncestor(next, base)).toBe(false);
    git(repo, 'checkout', '--quiet', '--detach');
    expect(await client.currentBranch()).toBeUndefined();
  });

  it('lists changed files and commits them all', async () => {
    const client = new GitCli(repo);
    expect(await client.changedFiles()).toEqual([]);
    await writeFile(join(repo, 'new.txt'), 'x');
    await writeFile(join(repo, 'README.md'), 'changed');
    expect((await client.changedFiles()).sort()).toEqual(['README.md', 'new.txt']);
    const sha = await client.commitAll('limnos(x): test');
    expect(sha).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('limnos(x): test');
    expect(await client.changedFiles()).toEqual([]);
  });

  it('creates and checks out branches, and reports git errors', async () => {
    const client = new GitCli(repo);
    await client.createBranch('feature', 'main');
    await client.checkout('feature');
    expect(git(repo, 'branch', '--show-current')).toBe('feature');
    await expect(client.checkout('missing')).rejects.toBeInstanceOf(GitError);
  });
});
