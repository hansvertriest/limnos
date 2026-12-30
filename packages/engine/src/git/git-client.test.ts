import { existsSync } from 'node:fs';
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

  it('lists local and remote-tracking branches, newest commit first, without symbolic refs', async () => {
    const remote = await root.repo('remote');
    git(remote, 'checkout', '--quiet', '-b', 'feature-x');
    git(remote, 'commit', '--quiet', '--allow-empty', '-m', 'feature');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'fetch', '--quiet', 'origin');
    git(repo, 'remote', 'set-head', 'origin', 'main');
    git(repo, 'branch', 'older', 'main');
    git(repo, 'checkout', '--quiet', '-b', 'newer');
    process.env['GIT_COMMITTER_DATE'] = '2031-01-01T00:00:00';
    try {
      git(repo, 'commit', '--quiet', '--allow-empty', '-m', 'newer');
    } finally {
      delete process.env['GIT_COMMITTER_DATE'];
    }
    git(repo, 'checkout', '--quiet', 'main');
    const branches = await new GitCli(repo).listBranches();
    expect(branches.local[0]).toBe('newer');
    expect([...branches.local].sort()).toEqual(['main', 'newer', 'older']);
    expect(branches.remote).toEqual(expect.arrayContaining(['origin/main', 'origin/feature-x']));
    expect(branches.remote).not.toContain('origin/HEAD');
    expect(branches.remote).toHaveLength(2);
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

  describe('replay primitives', () => {
    /** main gets `base`, a branch `side` from the initial commit gets two commits. */
    async function diverged(sideContent: string): Promise<{ client: GitCli; base: string; side: string[] }> {
      const client = new GitCli(repo);
      const start = await client.headSha();
      git(repo, 'checkout', '--quiet', '-b', 'side');
      await writeFile(join(repo, 'a.txt'), sideContent);
      const one = await client.commitAll('side one');
      await writeFile(join(repo, 'b.txt'), 'b\n');
      const two = await client.commitAll('side two');
      git(repo, 'checkout', '--quiet', 'main');
      await writeFile(join(repo, 'a.txt'), 'main\n');
      await client.commitAll('main change');
      expect(await client.commitsBetween(start, two)).toEqual([one, two]);
      return { client, base: start, side: [one, two] };
    }

    it('cherry-picks keeping the message, and fast-forwards', async () => {
      const client = new GitCli(repo);
      const start = await client.headSha();
      git(repo, 'checkout', '--quiet', '-b', 'side');
      await writeFile(join(repo, 'b.txt'), 'b\n');
      const one = await client.commitAll('side one');
      git(repo, 'checkout', '--quiet', 'main');
      await writeFile(join(repo, 'c.txt'), 'c\n');
      await client.commitAll('main change');
      const picked = await client.cherryPick(one);
      expect(picked.ok).toBe(true);
      expect(git(repo, 'log', '-1', '--format=%s')).toBe('side one');
      git(repo, 'checkout', '--quiet', '-b', 'ff', start);
      await client.fastForward(one);
      expect(await client.headSha()).toBe(one);
      await expect(client.fastForward(start)).resolves.toBeUndefined();
    });

    it('reports a conflicting pick, aborts it, and applies the range three-way with markers', async () => {
      const { client, base, side } = await diverged('side\n');
      const head = await client.headSha();
      const picked = await client.cherryPick(side[0] ?? '');
      expect(picked).toEqual({ ok: false, conflicted: ['a.txt'] });
      await client.abortCherryPick();
      expect(await client.headSha()).toBe(head);
      expect(await client.changedFiles()).toEqual([]);

      const conflicted = await client.applyRange(base, side[1] ?? '');
      expect(conflicted).toEqual(['a.txt']);
      expect(await client.headSha()).toBe(head);
      expect(await client.unresolvedPaths(['a.txt', 'b.txt'])).toEqual(['a.txt']);
      // Resolved in the file and staged, but a marker left behind still counts.
      await writeFile(join(repo, 'a.txt'), 'main\n=======\nside\n');
      await client.stage(['a.txt']);
      expect(await client.unresolvedPaths(['a.txt'])).toEqual(['a.txt']);
      await writeFile(join(repo, 'a.txt'), 'main and side\n');
      expect(await client.unresolvedPaths(['a.txt', 'gone.txt'])).toEqual([]);
      await client.commitAll('squashed');
      expect(git(repo, 'show', 'HEAD:b.txt')).toBe('b');

      await client.resetHard(head);
      expect(await client.headSha()).toBe(head);
    });

    it('leaves modify/delete and rename/delete conflicts of a range unmerged, with no pick in progress', async () => {
      const client = new GitCli(repo);
      await writeFile(join(repo, 'm.txt'), 'm\n');
      await writeFile(join(repo, 'r.txt'), 'r\n');
      const base = await client.commitAll('base');
      git(repo, 'checkout', '--quiet', '-b', 'side');
      await writeFile(join(repo, 'm.txt'), 'm changed\n');
      git(repo, 'mv', 'r.txt', 'renamed.txt');
      await writeFile(join(repo, 'new.txt'), 'new\n');
      const tip = await client.commitAll('side');
      git(repo, 'checkout', '--quiet', 'main');
      git(repo, 'rm', '--quiet', 'm.txt', 'r.txt');
      const head = await client.commitAll('main deletes');

      const conflicted = await client.applyRange(base, tip);
      expect(conflicted).toEqual(['m.txt', 'renamed.txt']);
      expect(await client.headSha()).toBe(head);
      expect(git(repo, 'status', '--porcelain')).toContain('A  new.txt');
      // The pick is not left in progress, so a plain commit concludes it once resolved.
      expect(existsSync(join(repo, '.git', 'CHERRY_PICK_HEAD'))).toBe(false);
      await client.stage(['m.txt', 'renamed.txt']);
      await client.commitAll('resolved');
      expect(git(repo, 'show', 'HEAD:m.txt')).toBe('m changed');
      expect(git(repo, 'rev-list', '--count', `${head}..HEAD`)).toBe('1');
    });

    it('applies a range cleanly without committing', async () => {
      const { client, base, side } = await diverged('main\n');
      const head = await client.headSha();
      expect(await client.applyRange(base, side[1] ?? '')).toEqual([]);
      expect(await client.headSha()).toBe(head);
      expect(await client.changedFiles()).toEqual(['b.txt']);
    });
  });
});
