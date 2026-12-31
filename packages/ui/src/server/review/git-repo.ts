import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Big diffs and blames fit; git's own output for a huge PR is the limit, not ours. */
const MAX_BUFFER = 256 * 1024 * 1024;

/** A commit on a PR: its full SHA and its subject line. */
export interface GitCommit {
  readonly sha: string;
  readonly subject: string;
}

/** What a review reads from a repo. An interface, so the review can be tested on any git double. */
export interface GitReader {
  /** The commits in `base..head`, oldest first (the run's branches are linear). */
  commits(base: string, head: string): Promise<GitCommit[]>;
  /** The unified diff `base..head`, renames detected. */
  diff(base: string, head: string): Promise<string>;
  /** Per head-side line (1-based) of `path` at `head`, the commit that last changed it. */
  blame(head: string, path: string): Promise<Map<number, string>>;
  /**
   * Per base-side line (1-based) of `path` at `base`, the last commit in `base..head` that still
   * had it (the base commit itself when the first commit removed it).
   */
  reverseBlame(base: string, head: string, path: string): Promise<Map<number, string>>;
  /** A file's text at a commit; undefined when it isn't there. */
  show(commit: string, path: string): Promise<string | undefined>;
  /** Whether the repository still has this commit. */
  commitExists(sha: string): Promise<boolean>;
  /** Whether `ancestor` is in `head`'s history (a commit is its own ancestor). */
  isAncestor(ancestor: string, head: string): Promise<boolean>;
  /**
   * The commits of `head` that `base` doesn't hold: not reachable from `base`, and no commit of
   * `base` makes the same change (a replayed commit with a new SHA is held).
   */
  unheld(base: string, head: string): Promise<Set<string>>;
}

/** `git` on one repo, through the CLI (Adapter). Never changes the repo. */
export class GitRepo implements GitReader {
  constructor(private readonly dir: string) {}

  public async commits(base: string, head: string): Promise<GitCommit[]> {
    const text = await this.git(['log', '--reverse', '--format=%H%x00%s', `${base}..${head}`]);
    return text.split('\n').filter(line => line !== '').map(line => {
      const [sha = '', subject = ''] = line.split('\0');
      return { sha, subject };
    });
  }

  public diff(base: string, head: string): Promise<string> {
    return this.git(['diff', '--no-color', '--no-ext-diff', '-M', base, head]);
  }

  public async blame(head: string, path: string): Promise<Map<number, string>> {
    return parsePorcelain(await this.git(['blame', '--porcelain', head, '--', path]));
  }

  public async reverseBlame(base: string, head: string, path: string): Promise<Map<number, string>> {
    // Reverse blame names lines by their number in `base`, the left end of the range.
    return parsePorcelain(await this.git(['blame', '--porcelain', '--reverse', `${base}..${head}`, '--', path]));
  }

  public async show(commit: string, path: string): Promise<string | undefined> {
    try {
      return await this.git(['show', `${commit}:${path}`]);
    } catch {
      return undefined;
    }
  }

  public async commitExists(sha: string): Promise<boolean> {
    return this.succeeds(['cat-file', '-e', `${sha}^{commit}`]);
  }

  public async isAncestor(ancestor: string, head: string): Promise<boolean> {
    return this.succeeds(['merge-base', '--is-ancestor', ancestor, head]);
  }

  public async unheld(base: string, head: string): Promise<Set<string>> {
    const text = await this.git(['log', '--cherry-pick', '--right-only', '--no-merges', '--format=%H', `${base}...${head}`]);
    return new Set(text.split('\n').filter(line => line !== ''));
  }

  private async succeeds(args: readonly string[]): Promise<boolean> {
    try {
      await this.git(args);
      return true;
    } catch {
      return false;
    }
  }

  private async git(args: readonly string[]): Promise<string> {
    const env = { ...process.env };
    delete env['GIT_DIR'];
    delete env['GIT_WORK_TREE'];
    const { stdout } = await run('git', args, { cwd: this.dir, encoding: 'utf8', maxBuffer: MAX_BUFFER, env });
    return stdout;
  }
}

/** `git blame --porcelain`: each line group starts `<sha> <orig line> <final line> [<count>]`. */
function parsePorcelain(text: string): Map<number, string> {
  const lines = new Map<number, string>();
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{40}) \d+ (\d+)/.exec(line);
    if (match !== null) {
      lines.set(Number(match[2]), match[1] ?? '');
    }
  }
  return lines;
}
