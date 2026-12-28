import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBaseIndex, buildOverlay, merge, rebase } from 'dyffle';
import type { Index } from 'dyffle';
import type { ReviewProgress } from '../../contract/ui-api-contract.js';
import { ReviewCache } from './review-cache.js';

/** One PR to analyse: plain data, so it can cross into a worker thread. */
export interface AnalysisRequest {
  /** A git checkout of the repo (the source repo); only read, and used to add temp worktrees. */
  readonly repoDir: string;
  /** Folders whose `node_modules` the analysis may borrow for type resolution, first one found wins. */
  readonly nodeModulesFrom: readonly string[];
  readonly base: string;
  readonly head: string;
  readonly cacheDir: string;
  /** Where the temp worktrees go (`<project>/.limnos/review-trees`); the system temp folder without one. */
  readonly workDir?: string;
}

export type ProgressListener = (progress: ReviewProgress) => void;

/**
 * dyffle on a PR, the way drums drives it on a branch: a base index of the base commit (from the
 * cache, or built once and cached), an overlay of the head commit with the diff, merged into an
 * index that carries the checks. The merged index rebased onto the head is cached as that commit's
 * base index, so a stack's next PR starts from it. Each commit is indexed in a detached temp worktree of its own, so
 * the run's worktree (which a running step may be changing) is never read. Synchronous and CPU
 * bound: run it in a worker (see `dyffle-worker.ts`).
 */
export function analyzeChange(request: AnalysisRequest, onProgress: ProgressListener): Index {
  const cache = new ReviewCache(request.cacheDir);
  const cached = cache.readSync(cache.changePath(request.base, request.head));
  if (cached !== undefined) {
    return cached;
  }
  const base = baseIndex(request, cache, onProgress);
  onProgress({ phase: 'change' });
  const overlay = inWorktree(request, request.head, root => buildOverlay({
    root,
    diff: git(request.repoDir, ['diff', '--no-color', '--no-ext-diff', '-M', request.base, request.head]),
    baseCommit: request.base,
    headCommit: request.head,
    log: progressLog('change', onProgress),
  }));
  const merged = merge(base, overlay);
  merged.root = request.repoDir;
  cache.writeSync(cache.changePath(request.base, request.head), merged);
  // The head is the next PR's base (slice n+1 against slice n): keep it as a base index, so that PR skips indexing it.
  if (cache.readSync(cache.basePath(request.head))?.kind !== 'base') {
    const next = rebase(merged, request.head);
    next.root = request.repoDir;
    cache.writeSync(cache.basePath(request.head), next);
  }
  return merged;
}

function baseIndex(request: AnalysisRequest, cache: ReviewCache, onProgress: ProgressListener): Index {
  const path = cache.basePath(request.base);
  const cached = cache.readSync(path);
  if (cached !== undefined && cached.kind === 'base') {
    return cached;
  }
  onProgress({ phase: 'base' });
  const index = inWorktree(request, request.base, root => buildBaseIndex({ root, log: progressLog('base', onProgress) }));
  index.commit = request.base;
  index.root = request.repoDir;
  cache.writeSync(path, index);
  return index;
}

/** dyffle logs `Indexing <n> files`, then `  <i>/<n>` every 200 files: progress for the UI. */
function progressLog(phase: 'base' | 'change', onProgress: ProgressListener): (message: string) => void {
  let total: number | undefined;
  return message => {
    const start = /^Indexing (\d+) files/.exec(message);
    const step = /^\s*(\d+)\/(\d+)\s*$/.exec(message);
    if (start !== null) {
      total = Number(start[1]);
      onProgress({ phase, done: 0, total });
    } else if (step !== null) {
      total = Number(step[2]);
      onProgress({ phase, done: Number(step[1]), total });
    }
  };
}

/** Runs `work` on a detached temp worktree at `commit`, removed afterwards whatever happens. */
function inWorktree(request: AnalysisRequest, commit: string, work: (root: string) => Index): Index {
  const workDir = request.workDir ?? tmpdir();
  mkdirSync(workDir, { recursive: true });
  // The pid in the name tells a later server whose trees these are (see sweepTrees).
  const parent = mkdtempSync(join(workDir, `limnos-review-${process.pid}-`));
  const root = join(parent, 'tree');
  try {
    git(request.repoDir, ['worktree', 'add', '--detach', '--quiet', root, commit]);
    // Types resolve from a node_modules nearby: the run's worktree may have one, the source repo too.
    const modules = request.nodeModulesFrom.map(dir => join(dir, 'node_modules')).find(dir => existsSync(dir));
    if (modules !== undefined && !existsSync(join(root, 'node_modules'))) {
      symlinkSync(modules, join(root, 'node_modules'), 'dir');
    }
    return work(root);
  } finally {
    // Drop the borrowed node_modules link first, so removing the worktree can never reach into it.
    if (isLink(join(root, 'node_modules'))) {
      rmSync(join(root, 'node_modules'), { force: true });
    }
    try {
      git(request.repoDir, ['worktree', 'remove', '--force', root]);
    } catch {
      // Not added, or already gone: prune below drops what is left of it.
    }
    rmSync(parent, { recursive: true, force: true });
    try {
      git(request.repoDir, ['worktree', 'prune']);
    } catch {
      // Best effort.
    }
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function git(cwd: string, args: readonly string[]): string {
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env });
}

/**
 * Removes the temp trees in `workDir` that no running process owns: left by a server that was killed
 * or a worker that was stopped mid-analysis. `alive` is a seam for tests.
 */
export function sweepTrees(workDir: string, alive: (pid: number) => boolean = isAlive, mine?: number): void {
  let names: string[];
  try {
    names = readdirSync(workDir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(/^limnos-review-(\d+)-/.exec(name)?.[1]);
    if (Number.isInteger(pid) && (pid === mine || !alive(pid))) {
      rmSync(join(workDir, name), { recursive: true, force: true });
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
