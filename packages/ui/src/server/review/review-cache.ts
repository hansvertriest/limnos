import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Index } from 'dyffle';

/** The cache folder, relative to the project root. */
export const REVIEW_CACHE_DIR = '.limnos/review-cache';

/**
 * dyffle indexes on disk, so a review is built once: `base-<sha>.json` is a repo's base index at
 * the commit a run started from (shared by every run and repo at that commit), and
 * `change-<base>-<head>.json` the analysed PR. Both are keyed by commits, which never change, so
 * an entry never goes stale; deleting the folder only costs a rebuild. Files are written to a
 * temp file and renamed, so a reader never sees half of one.
 */
export class ReviewCache {
  constructor(public readonly dir: string) {}

  public basePath(sha: string): string {
    return join(this.dir, `base-${sha}.json`);
  }

  public changePath(base: string, head: string): string {
    return join(this.dir, `change-${base}-${head}.json`);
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
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(index));
      renameSync(tmp, path);
    } catch {
      rmSync(tmp, { force: true });
    }
  }
}
