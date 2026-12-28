/** @mechanic review-buddy */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The checkouts folder, relative to the project root (next to `.limnos/reviews`). */
export const REVIEW_CHECKOUTS_DIR = '.limnos/review-checkouts';

/** How many heads of one source repo keep a checkout; the least recently used beyond this are removed. */
export const KEEP_PER_REPO = 3;

/** Read-only copies of a PR's code at a commit, for the buddy to read. */
export interface CodeCheckouts {
  /** A folder with `repoDir`'s tree at `commit`; the same folder for the same repo and commit, across restarts. */
  at(repoDir: string, commit: string): Promise<string>;
  /** Waits for checkouts being made; the checkouts themselves stay for the next start. */
  close(): Promise<void>;
}

/**
 * Detached worktrees of the source repo at stable paths, `<dir>/<repo>-<hash>/<commit>`: never the
 * run's worktree (a running step may be changing it), and never a branch, so nothing the buddy could
 * do moves a ref. The path is the same for a repo and commit across restarts, so the Agent SDK (which
 * keys its sessions by working directory) can resume the buddy's session. A checkout that is there is
 * reused when it is still at its commit, else made again; each repo keeps its {@link KEEP_PER_REPO}
 * most recently used heads and the rest are removed and pruned.
 */
export class HeadCheckouts implements CodeCheckouts {
  private readonly made = new Map<string, Promise<string>>();
  private readonly pruned = new Set<string>();

  constructor(public readonly dir: string) {}

  public async at(repoDir: string, commit: string): Promise<string> {
    const key = `${repoDir}\0${commit}`;
    let checkout = this.made.get(key);
    if (checkout === undefined) {
      checkout = this.make(repoDir, commit);
      this.made.set(key, checkout);
      checkout.catch(() => this.made.delete(key));
    }
    const root = await checkout;
    await utimes(root, new Date(), new Date()).catch(() => undefined);
    return root;
  }

  public async close(): Promise<void> {
    await Promise.allSettled([...this.made.values()]);
  }

  /**
   * At server start: removes what an earlier server left behind in the temp folder, the
   * `limnos-buddy-*` checkouts of the layout before this one and `limnos-review-*` dyffle trees,
   * once they are an hour old (a running server's trees are younger).
   */
  public static async sweepTemp(olderThanMs = 60 * 60_000, temp = tmpdir()): Promise<void> {
    const names = await readdir(temp).catch(() => [] as string[]);
    for (const name of names.filter(n => n.startsWith('limnos-buddy-') || n.startsWith('limnos-review-'))) {
      const path = join(temp, name);
      const info = await stat(path).catch(() => undefined);
      if (info?.isDirectory() === true && Date.now() - info.mtimeMs > olderThanMs) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  private async make(repoDir: string, commit: string): Promise<string> {
    const folder = join(this.dir, repoFolder(repoDir));
    const root = join(folder, commit);
    if (!this.pruned.has(repoDir)) {
      // Drops registrations of checkouts whose folder is gone (a crashed server, a deleted folder).
      this.pruned.add(repoDir);
      await git(repoDir, ['worktree', 'prune']).catch(() => undefined);
    }
    if (await headOf(root) !== commit) {
      await this.remove(repoDir, root);
      await mkdir(folder, { recursive: true });
      await git(repoDir, ['worktree', 'add', '--detach', '--quiet', '--force', root, commit]);
    }
    await this.trim(repoDir, folder, root);
    return root;
  }

  /** Keeps the repo's most recently used heads, removing the rest. */
  private async trim(repoDir: string, folder: string, current: string): Promise<void> {
    const names = await readdir(folder).catch(() => [] as string[]);
    const heads = await Promise.all(names.map(async name => ({ path: join(folder, name), used: (await stat(join(folder, name)).catch(() => undefined))?.mtimeMs ?? 0 })));
    const old = heads.filter(head => head.path !== current).sort((a, b) => b.used - a.used).slice(KEEP_PER_REPO - 1);
    for (const head of old) {
      this.made.delete(`${repoDir}\0${basename(head.path)}`);
      await this.remove(repoDir, head.path);
    }
  }

  private async remove(repoDir: string, root: string): Promise<void> {
    await git(repoDir, ['worktree', 'remove', '--force', root]).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    await git(repoDir, ['worktree', 'prune']).catch(() => undefined);
  }
}

/** `<repo name>-<8 hex of its path>`: readable, and two repos with one name don't share a folder. */
function repoFolder(repoDir: string): string {
  const name = basename(repoDir).replace(/[^\w.-]/g, '_') || 'repo';
  return `${name}-${createHash('sha256').update(repoDir).digest('hex').slice(0, 8)}`;
}

/** The commit a checkout is at; undefined when there is none (or it is broken). */
async function headOf(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', ['rev-parse', 'HEAD'], { cwd: root, env: cleanEnv() });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

async function git(dir: string, args: readonly string[]): Promise<void> {
  await run('git', args, { cwd: dir, env: cleanEnv() });
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  return env;
}
