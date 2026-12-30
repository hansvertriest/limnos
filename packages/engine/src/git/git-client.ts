/**
 * @mechanic git-client
 * @responsibility Run git operations on one repository.
 * @hides An Adapter over the git CLI (child_process). Hides commands, output parsing and git errors.
 * @interface topLevel, commonDir, resolveCommit, addWorktree (on a new branch, or detached), createBranch, checkout, changedFiles, commitAll(message) → sha, branchSha, headSha, currentBranch, isAncestor, removeWorktree, pruneWorktrees, deleteBranch, commitsBetween, cherryPick(sha) → new sha or the conflicted paths, abortCherryPick, applyRange (three-way, uncommitted) → the conflicted paths, worktreeStates, unresolvedPaths(candidates, states left by the conflict), stage, resetHard, fastForward, listBranches() → local branch names and remote-tracking branch names (as `origin/feature-x`, symbolic refs such as `origin/HEAD` left out), each list newest commit first.
 * @rejected A JS git library: weaker worktree support than the real CLI. Also rejected: shelling out to git wherever needed, which leaves git output parsing in five places.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** Git operations on one repository or worktree. */
export interface GitClient {
  /** The repo's top-level folder, or undefined if the path is not inside a git work tree. */
  topLevel(): Promise<string | undefined>;
  /**
   * The absolute real path of the repository's shared git dir (`--git-common-dir`). A repo and
   * its linked worktrees share it, so it tells whether two folders are the same repository.
   */
  commonDir(): Promise<string>;
  /** The commit a ref points at, or undefined if it doesn't resolve. */
  resolveCommit(ref: string): Promise<string | undefined>;
  /** Adds a worktree at `path` on a new branch `branch` that starts at `startPoint`; without a branch, detached at `startPoint`. */
  addWorktree(path: string, branch: string | undefined, startPoint: string): Promise<void>;
  createBranch(name: string, at: string): Promise<void>;
  checkout(name: string): Promise<void>;
  /** Paths with uncommitted changes, untracked files included. */
  changedFiles(): Promise<string[]>;
  /** Stages everything and commits it; returns the new commit's SHA. */
  commitAll(message: string): Promise<string>;
  /** The SHA a local branch points at, or undefined if it doesn't exist. */
  branchSha(name: string): Promise<string | undefined>;
  headSha(): Promise<string>;
  /** The branch HEAD is on, or undefined when HEAD is detached. */
  currentBranch(): Promise<string | undefined>;
  /** Removes a worktree (and its folder), even with changes in it. */
  removeWorktree(path: string): Promise<void>;
  /** Forgets worktrees whose folder is gone. */
  pruneWorktrees(): Promise<void>;
  /** Deletes a local branch, merged or not. */
  deleteBranch(name: string): Promise<void>;
  /** Whether `ancestor` is `descendant` or one of its ancestors. */
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
  /** The commits in `from..to`, oldest first (merges left out). */
  commitsBetween(from: string, to: string): Promise<string[]>;
  /** Cherry-picks one commit onto HEAD, keeping its message; on a conflict the pick is left in progress. */
  cherryPick(sha: string): Promise<CherryPickResult>;
  /** Abandons a cherry-pick in progress, back to the HEAD before it. */
  abortCherryPick(): Promise<void>;
  /**
   * Applies the whole change `from..to` to the worktree and index as one uncommitted three-way
   * merge (a squash of the range, cherry-picked without committing); returns the paths left
   * unmerged, modify/delete and binary conflicts included (empty when it applied cleanly).
   */
  applyRange(from: string, to: string): Promise<string[]>;
  /**
   * A fingerprint of each path's worktree state (its content, or absent), to tell later whether a
   * conflicted file was touched since.
   */
  worktreeStates(paths: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /**
   * The paths of `candidates` that still hold a conflict marker line, plus the paths still unmerged
   * in the index. With `leftAt` (the worktree states right after the conflict), an unmerged path
   * counts only while its worktree state is unchanged: one edited without `git add` is taken as
   * resolved, while an untouched binary or modify/delete conflict is not.
   */
  unresolvedPaths(candidates?: readonly string[], leftAt?: ReadonlyMap<string, string>): Promise<string[]>;
  /** Stages these paths as they are in the worktree (a deleted one as deleted), which marks them resolved. */
  stage(paths: readonly string[]): Promise<void>;
  /** Moves HEAD (and its branch) to `sha`, discarding changes to tracked files. */
  resetHard(sha: string): Promise<void>;
  /** Moves HEAD (and its branch) forward to `sha`; fails unless it is a fast-forward. */
  fastForward(sha: string): Promise<void>;
  /**
   * The local branch names and the remote-tracking branch names (`origin/feature-x`), each list
   * newest commit first; symbolic refs such as `origin/HEAD` are left out.
   */
  listBranches(): Promise<BranchList>;
}

/** A repository's branches: local names and remote-tracking names, each newest commit first. */
export interface BranchList {
  readonly local: readonly string[];
  readonly remote: readonly string[];
}

/** What a cherry-pick did: the new commit, or the paths that conflicted. */
export type CherryPickResult =
  | { readonly ok: true; readonly sha: string }
  | { readonly ok: false; readonly conflicted: readonly string[] };

/** A line git writes into a file with a conflict (`<<<<<<< `, `=======`, `>>>>>>> `). */
const CONFLICT_MARKER = /^(<{7}|>{7})( |$)|^={7}$/m;

/** The worktree state of a path that doesn't exist. */
const ABSENT = 'absent';

/** Opens a git client on a folder (Factory). */
export type GitClientFactory = (path: string) => GitClient;

/** Raised when a git command fails; carries git's own message. */
export class GitError extends Error {}

/** Variables that would point git at another repository than `cwd`. */
const LEAKY_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'];

/**
 * A copy of `env` without the variables that would point git at another repository than the
 * working folder. Steps get their base env through this too, so git inside a step works on its
 * worktree even when Limnos itself was started from a git hook.
 */
export function withoutLeakyGitEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const clean = { ...env };
  for (const name of LEAKY_ENV) {
    delete clean[name];
  }
  return clean;
}
const FALLBACK_IDENTITY = ['-c', 'user.name=Limnos', '-c', 'user.email=limnos@localhost'];

/** The git CLI behind {@link GitClient}. */
export class GitCli implements GitClient {
  constructor(private readonly cwd: string) {}

  public async topLevel(): Promise<string | undefined> {
    return (await this.tryGit(['rev-parse', '--show-toplevel']))?.trim();
  }

  public async commonDir(): Promise<string> {
    const dir = (await this.git(['rev-parse', '--git-common-dir'])).trim();
    return realpath(resolve(this.cwd, dir));
  }

  public async resolveCommit(ref: string): Promise<string | undefined> {
    return (await this.tryGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]))?.trim();
  }

  public async addWorktree(path: string, branch: string | undefined, startPoint: string): Promise<void> {
    await this.git(['worktree', 'add', ...branch !== undefined ? ['-b', branch] : ['--detach'], path, startPoint]);
  }

  public async createBranch(name: string, at: string): Promise<void> {
    await this.git(['branch', name, at]);
  }

  public async checkout(name: string): Promise<void> {
    await this.git(['checkout', name]);
  }

  public async changedFiles(): Promise<string[]> {
    const out = await this.git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const files: string[] = [];
    const records = out.split('\0');
    for (let i = 0; i < records.length; i++) {
      const record = records[i] ?? '';
      if (record.length < 4) {
        continue;
      }
      files.push(record.slice(3));
      // A rename or copy is followed by its source path.
      if (record[0] === 'R' || record[0] === 'C') {
        i++;
      }
    }
    return files;
  }

  public async commitAll(message: string): Promise<string> {
    await this.git(['add', '--all']);
    // Hooks are skipped: the engine commits leftover changes mechanically; checks are a later feature.
    await this.git([...await this.identity(), 'commit', '--no-verify', '--quiet', '-m', message]);
    return this.headSha();
  }

  public async commitsBetween(from: string, to: string): Promise<string[]> {
    const out = await this.git(['rev-list', '--reverse', '--no-merges', `${from}..${to}`]);
    return out.split('\n').map(line => line.trim()).filter(line => line !== '');
  }

  public async cherryPick(sha: string): Promise<CherryPickResult> {
    try {
      // A commit that is empty on the new base is kept, so every replayed commit has a counterpart.
      await this.git([...await this.identity(), 'cherry-pick', '--allow-empty', '--keep-redundant-commits', sha]);
    } catch (error) {
      const conflicted = await this.unmergedPaths();
      if (conflicted.length === 0) {
        throw error;
      }
      return { ok: false, conflicted };
    }
    return { ok: true, sha: await this.headSha() };
  }

  public async abortCherryPick(): Promise<void> {
    await this.git(['cherry-pick', '--abort']);
  }

  public async applyRange(from: string, to: string): Promise<string[]> {
    // One squash commit of the range on its old base, picked without committing: ort's 3-way merge
    // leaves every conflict (content, binary, modify/delete, rename/delete) as an unmerged path,
    // where `git apply --3way` aborts the whole patch on the last two.
    const [fromTree, toTree] = await Promise.all([this.resolveTree(from), this.resolveTree(to)]);
    if (fromTree === toTree) {
      return [];
    }
    const squash = (await this.git([...await this.identity(), 'commit-tree', `${to}^{tree}`, '-p', from, '-m', 'limnos: squashed replay'])).trim();
    try {
      await this.git([...await this.identity(), 'cherry-pick', '--no-commit', squash]);
    } catch (error) {
      const conflicted = await this.unmergedPaths();
      if (conflicted.length === 0) {
        throw error;
      }
      return conflicted;
    }
    return [];
  }

  public async worktreeStates(paths: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const states = new Map<string, string>();
    for (const path of paths) {
      try {
        states.set(path, createHash('sha256').update(await readFile(join(this.cwd, path))).digest('hex'));
      } catch {
        states.set(path, ABSENT);
      }
    }
    return states;
  }

  public async unresolvedPaths(candidates: readonly string[] = [], leftAt?: ReadonlyMap<string, string>): Promise<string[]> {
    const unmerged = await this.unmergedPaths();
    const states = leftAt === undefined ? undefined : await this.worktreeStates(unmerged);
    const unresolved = new Set(unmerged.filter(path => states === undefined || !leftAt?.has(path) || states.get(path) === leftAt.get(path)));
    for (const path of [...candidates, ...unmerged]) {
      if (unresolved.has(path)) {
        continue;
      }
      try {
        if (CONFLICT_MARKER.test(await readFile(join(this.cwd, path), 'utf8'))) {
          unresolved.add(path);
        }
      } catch {
        // A deleted file holds no markers.
      }
    }
    return [...unresolved].sort();
  }

  public async stage(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    // A path already removed from both the worktree and the index (`git rm`) has nothing to stage,
    // and naming it would fail the pathspec.
    const indexed = new Set((await this.git(['ls-files', '-z', '--', ...paths])).split('\0'));
    const present = await this.worktreeStates(paths);
    const stageable = paths.filter(path => indexed.has(path) || present.get(path) !== ABSENT);
    if (stageable.length > 0) {
      await this.git(['add', '--all', '--', ...stageable]);
    }
  }

  public async resetHard(sha: string): Promise<void> {
    await this.git(['reset', '--hard', '--quiet', sha]);
  }

  public async fastForward(sha: string): Promise<void> {
    await this.git(['merge', '--ff-only', '--quiet', sha]);
  }

  private async resolveTree(rev: string): Promise<string> {
    return (await this.git(['rev-parse', `${rev}^{tree}`])).trim();
  }

  private async unmergedPaths(): Promise<string[]> {
    const out = await this.git(['diff', '--name-only', '--diff-filter=U', '-z']);
    return [...new Set(out.split('\0').filter(path => path !== ''))].sort();
  }

  /** A fallback author when the repo has none configured. */
  private async identity(): Promise<readonly string[]> {
    return await this.tryGit(['config', 'user.email']) === undefined ? FALLBACK_IDENTITY : [];
  }

  public async branchSha(name: string): Promise<string | undefined> {
    return this.resolveCommit(`refs/heads/${name}`);
  }

  public async headSha(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).trim();
  }

  public async currentBranch(): Promise<string | undefined> {
    return (await this.tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD']))?.trim();
  }

  public async removeWorktree(path: string): Promise<void> {
    await this.git(['worktree', 'remove', '--force', path]);
  }

  public async pruneWorktrees(): Promise<void> {
    await this.git(['worktree', 'prune']);
  }

  public async deleteBranch(name: string): Promise<void> {
    await this.git(['branch', '-D', name]);
  }

  public async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return await this.tryGit(['merge-base', '--is-ancestor', ancestor, descendant]) !== undefined;
  }

  public async listBranches(): Promise<BranchList> {
    const out = await this.git(['for-each-ref', '--sort=-committerdate', '--format=%(refname)%00%(symref)', 'refs/heads', 'refs/remotes']);
    const local: string[] = [];
    const remote: string[] = [];
    for (const line of out.split('\n')) {
      const [ref = '', symref = ''] = line.split('\0');
      if (ref === '' || symref !== '') {
        continue;
      }
      if (ref.startsWith('refs/heads/')) {
        local.push(ref.slice('refs/heads/'.length));
      } else if (ref.startsWith('refs/remotes/')) {
        remote.push(ref.slice('refs/remotes/'.length));
      }
    }
    return { local, remote };
  }

  private git(args: readonly string[]): Promise<string> {
    const env = withoutLeakyGitEnv(process.env);
    return new Promise((resolve, reject) => {
      execFile('git', args, { cwd: this.cwd, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          reject(new GitError(`git ${args.filter(a => !a.startsWith('user.')).join(' ')} failed in ${this.cwd}: ${detail}`));
          return;
        }
        resolve(stdout);
      });
    });
  }

  private async tryGit(args: readonly string[]): Promise<string | undefined> {
    try {
      return await this.git(args);
    } catch {
      return undefined;
    }
  }
}

/** The default factory: the git CLI. */
export const gitCli: GitClientFactory = path => new GitCli(path);
