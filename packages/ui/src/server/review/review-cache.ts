import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Index } from 'dyffle';

/** The cache folder, relative to the project root. */
export const REVIEW_CACHE_DIR = '.limnos/review-cache';

/** Where dyffle's temp worktrees go while it indexes, relative to the project root. */
export const REVIEW_TREES_DIR = '.limnos/review-trees';

/**
 * The format of what limnos keeps in the cache; bump it when the way an analysis is built or merged
 * changes, so old entries are not read as new ones.
 */
export const REVIEW_FORMAT_VERSION = 1;

/** The installed dyffle's version: an index is only valid for the dyffle that built it. */
export const DYFFLE_VERSION = dyffleVersion();

/** The cache's subfolder for this dyffle and this review format, e.g. `dyffle-0.12.0-beta.1.f1`. */
export const CACHE_VERSION = `dyffle-${DYFFLE_VERSION}.f${REVIEW_FORMAT_VERSION}`;

/**
 * dyffle indexes on disk, so a review is built once. Entries live in a subfolder per dyffle version
 * and review format ({@link CACHE_VERSION}): a dyffle upgrade starts a fresh cache instead of reading
 * indexes of an older shape. `base-<sha>.json` is a repo's base index at
 * the commit a run started from (shared by every run and repo at that commit), and
 * `change-<base>-<head>.json` the analysed PR. Both are keyed by commits, which never change, so
 * an entry never goes stale; deleting the folder only costs a rebuild. Files are written to a
 * temp file and renamed, so a reader never sees half of one.
 */
export class ReviewCache {
  /** `dir` is the cache folder itself (`.limnos/review-cache`); entries go in its version subfolder. */
  constructor(public readonly dir: string) {}

  public get versionDir(): string {
    return join(this.dir, CACHE_VERSION);
  }

  public basePath(sha: string): string {
    return join(this.versionDir, `base-${sha}.json`);
  }

  public changePath(base: string, head: string): string {
    return join(this.versionDir, `change-${base}-${head}.json`);
  }

  public hasChange(base: string, head: string): boolean {
    return existsSync(this.changePath(base, head));
  }

  public readSync(path: string): Index | undefined {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Index;
    } catch {
      return undefined;
    }
  }

  public async read(path: string): Promise<Index | undefined> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as Index;
    } catch {
      return undefined;
    }
  }

  /** Best effort: a cache that can't be written only costs the next review a rebuild. */
  public writeSync(path: string, index: Index): void {
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      mkdirSync(this.versionDir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(index));
      renameSync(tmp, path);
    } catch {
      rmSync(tmp, { force: true });
    }
  }
}

function dyffleVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const main = require.resolve('dyffle');
    // dist/index.js → the package folder; dyffle's exports don't include its package.json.
    for (let dir = dirname(main); dir !== dirname(dir); dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
        if (pkg.name === 'dyffle' && typeof pkg.version === 'string') {
          return pkg.version;
        }
      } catch {
        // Not here: go up.
      }
    }
  } catch {
    // Not resolvable: an unknown version still keys the cache apart from known ones.
  }
  return 'unknown';
}
