// Test helpers: throwaway git repos in a temp folder. Never points at a real user repo.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TempRoot {
  readonly dir: string;
  /** Creates a repo `<dir>/<name>` on branch `main` with one commit. */
  repo(name: string): Promise<string>;
  remove(): Promise<void>;
}

export async function tempRoot(prefix = 'limnos-'): Promise<TempRoot> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  return {
    dir,
    async repo(name: string): Promise<string> {
      const path = join(dir, name);
      await mkdir(path, { recursive: true });
      git(path, 'init', '--quiet', '--initial-branch=main');
      git(path, 'config', 'user.name', 'Test');
      git(path, 'config', 'user.email', 'test@example.com');
      await writeFile(join(path, 'README.md'), `# ${name}\n`);
      git(path, 'add', '--all');
      git(path, 'commit', '--quiet', '-m', 'initial');
      return path;
    },
    async remove(): Promise<void> {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Runs git in a folder and returns its trimmed output. */
export function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}
