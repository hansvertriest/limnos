/** @mechanic review-buddy */
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Read-only copies of a PR's code at a commit, for the buddy to read. */
export interface CodeCheckouts {
  /** A folder with `repoDir`'s tree at `commit`; made once per repo and commit. */
  at(repoDir: string, commit: string): Promise<string>;
  /** Removes every checkout made. */
  close(): Promise<void>;
}

/**
 * Detached temp worktrees of the source repo, one per commit: never the run's worktree (a running
 * step may be changing it), and never a branch, so nothing the buddy could do moves a ref.
 */
export class HeadCheckouts implements CodeCheckouts {
  private readonly made = new Map<string, Promise<{ readonly repoDir: string; readonly parent: string; readonly root: string }>>();

  public async at(repoDir: string, commit: string): Promise<string> {
    const key = `${repoDir}\0${commit}`;
    let checkout = this.made.get(key);
    if (checkout === undefined) {
      checkout = this.add(repoDir, commit);
      this.made.set(key, checkout);
      checkout.catch(() => this.made.delete(key));
    }
    return (await checkout).root;
  }

  public async close(): Promise<void> {
    const all = [...this.made.values()];
    this.made.clear();
    for (const pending of all) {
      try {
        const { repoDir, parent, root } = await pending;
        await git(repoDir, ['worktree', 'remove', '--force', root]).catch(() => undefined);
        await rm(parent, { recursive: true, force: true });
        await git(repoDir, ['worktree', 'prune']).catch(() => undefined);
      } catch {
        // A checkout that never got made has nothing to remove.
      }
    }
  }

  private async add(repoDir: string, commit: string): Promise<{ readonly repoDir: string; readonly parent: string; readonly root: string }> {
    const parent = await mkdtemp(join(tmpdir(), 'limnos-buddy-'));
    const root = join(parent, 'code');
    try {
      await git(repoDir, ['worktree', 'add', '--detach', '--quiet', root, commit]);
    } catch (error) {
      await rm(parent, { recursive: true, force: true });
      throw error;
    }
    return { repoDir, parent, root };
  }
}

async function git(dir: string, args: readonly string[]): Promise<void> {
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  await run('git', args, { cwd: dir, env });
}
