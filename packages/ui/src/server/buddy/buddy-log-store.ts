/**
 * @mechanic buddy-log-store
 * @responsibility Persist one PR's buddy conversation and fix list, so a reload or a server restart resumes them.
 * @hides The `<project>/.limnos/reviews/<run-id>/<repo>/` layout: `conversation.json` (the entries and the agent session id), `fixes.json` (the fixes, the done flag and the next fix number) and `fixes.md` (the markdown a rerun gets), plus `<run-id>/run-fixes.md` (every PR's list in one), each written to a temp file and renamed so a reader never sees half of one, and URL-encoding run ids and repo names into folder names, and refusing a file of a newer `formatVersion`.
 * @interface load(runId, repo) → saved buddy log (empty when there is none); saveConversation(…), saveFixes(…); fixesFile(runId, repo) → the path of `fixes.md`; saveRunFixes(runId, markdown) → the path of `run-fixes.md`.
 * @dependsOn ui-api-contract, review-fix-list
 * @rejected Storing it in the run's folder: `runs/` is the engine's layout and its contract (AGENTS.md); a review is the UI's.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BuddyEntry, ReviewFix } from '../../contract/ui-api-contract.js';
import { FixListMarkdown } from './fix-list.js';

/** The reviews folder, relative to the project root (next to `.limnos/review-cache`). */
export const REVIEWS_DIR = '.limnos/reviews';
const FORMAT_VERSION = 1;

/** The folder of one PR's review (`<reviews>/<run-id>/<pr-id>/`), names URL-encoded. */
export function prReviewFolder(dir: string, runId: string, pr: string): string {
  return join(dir, encodeURIComponent(runId), encodeURIComponent(pr));
}

export interface SavedConversation {
  /** The Agent SDK session to resume, once the first turn has run. */
  readonly sessionId?: string;
  readonly entries: readonly BuddyEntry[];
}

export interface SavedFixes {
  readonly fixes: readonly ReviewFix[];
  readonly done: boolean;
  readonly doneAt?: string;
  /** The number the next fix id gets, so a removed fix's id is never reused. */
  readonly nextFix: number;
}

export interface SavedBuddyLog {
  readonly conversation: SavedConversation;
  readonly fixes: SavedFixes;
}

/** Where buddy logs live. An interface, so the buddy can be tested in memory. */
export interface BuddyLogStore {
  load(runId: string, repo: string): Promise<SavedBuddyLog>;
  saveConversation(runId: string, repo: string, conversation: SavedConversation): Promise<void>;
  saveFixes(runId: string, repo: string, fixes: SavedFixes): Promise<void>;
  /** The absolute path of a PR's `fixes.md`, when the store keeps files. */
  fixesFile?(runId: string, repo: string): string;
  /** Writes the run's combined fix list (`run-fixes.md`) and answers its path, when the store keeps files. */
  saveRunFixes?(runId: string, markdown: string): Promise<string>;
}

export const EMPTY_LOG: SavedBuddyLog = { conversation: { entries: [] }, fixes: { fixes: [], done: false, nextFix: 1 } };

/** Buddy logs as files under the project (see {@link REVIEWS_DIR}). */
export class FileBuddyLogStore implements BuddyLogStore {
  private readonly markdown = new FixListMarkdown();

  constructor(public readonly dir: string) {}

  public folder(runId: string, repo: string): string {
    return prReviewFolder(this.dir, runId, repo);
  }

  public fixesFile(runId: string, repo: string): string {
    return join(this.folder(runId, repo), 'fixes.md');
  }

  public async saveRunFixes(runId: string, markdown: string): Promise<string> {
    const folder = join(this.dir, encodeURIComponent(runId));
    await mkdir(folder, { recursive: true });
    const path = join(folder, 'run-fixes.md');
    await writeAtomically(path, markdown);
    return path;
  }

  /**
   * A newer `formatVersion` than this server knows is refused (a newer limnos wrote it; reading it
   * as ours could lose data on the next save). A file without one is from before versioning, the same
   * shape as version 1, and read as that.
   */
  public async load(runId: string, repo: string): Promise<SavedBuddyLog> {
    const folder = this.folder(runId, repo);
    const conversation = checkedVersion(await readJson(join(folder, 'conversation.json')), join(folder, 'conversation.json'));
    const fixes = checkedVersion(await readJson(join(folder, 'fixes.json')), join(folder, 'fixes.json'));
    return {
      conversation: {
        ...typeof conversation?.['sessionId'] === 'string' ? { sessionId: conversation['sessionId'] } : {},
        entries: Array.isArray(conversation?.['entries']) ? conversation['entries'] as BuddyEntry[] : [],
      },
      fixes: {
        fixes: Array.isArray(fixes?.['fixes']) ? fixes['fixes'] as ReviewFix[] : [],
        done: fixes?.['done'] === true,
        ...typeof fixes?.['doneAt'] === 'string' ? { doneAt: fixes['doneAt'] } : {},
        nextFix: typeof fixes?.['nextFix'] === 'number' ? fixes['nextFix'] : 1,
      },
    };
  }

  public async saveConversation(runId: string, repo: string, conversation: SavedConversation): Promise<void> {
    await this.write(runId, repo, 'conversation.json', JSON.stringify({ formatVersion: FORMAT_VERSION, ...conversation }, null, 2));
  }

  public async saveFixes(runId: string, repo: string, fixes: SavedFixes): Promise<void> {
    await this.write(runId, repo, 'fixes.json', JSON.stringify({ formatVersion: FORMAT_VERSION, runId, repo, ...fixes }, null, 2));
    await this.write(runId, repo, 'fixes.md', this.markdown.render({ runId, repo, fixes: fixes.fixes, done: fixes.done }));
  }

  private async write(runId: string, repo: string, name: string, text: string): Promise<void> {
    const folder = this.folder(runId, repo);
    await mkdir(folder, { recursive: true });
    await writeAtomically(join(folder, name), text);
  }
}

/** Writes to a temp file and renames it, so a reader never sees half of one. */
async function writeAtomically(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, text.endsWith('\n') ? text : `${text}\n`);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/** Buddy logs in memory: for tests. */
export class MemoryBuddyLogStore implements BuddyLogStore {
  public readonly logs = new Map<string, SavedBuddyLog>();

  public load(runId: string, repo: string): Promise<SavedBuddyLog> {
    return Promise.resolve(this.logs.get(`${runId}/${repo}`) ?? EMPTY_LOG);
  }

  public saveConversation(runId: string, repo: string, conversation: SavedConversation): Promise<void> {
    const key = `${runId}/${repo}`;
    this.logs.set(key, { ...this.logs.get(key) ?? EMPTY_LOG, conversation });
    return Promise.resolve();
  }

  public saveFixes(runId: string, repo: string, fixes: SavedFixes): Promise<void> {
    const key = `${runId}/${repo}`;
    this.logs.set(key, { ...this.logs.get(key) ?? EMPTY_LOG, fixes });
    return Promise.resolve();
  }
}

/** The error a review saved by a newer limnos raises on load. */
export class NewerFormatError extends Error {}

function checkedVersion(value: Record<string, unknown> | undefined, path: string): Record<string, unknown> | undefined {
  const version = value?.['formatVersion'];
  if (typeof version === 'number' && version > FORMAT_VERSION) {
    throw new NewerFormatError(`${path} has formatVersion ${version}; this limnos reads up to ${FORMAT_VERSION}. Update limnos to open this review.`);
  }
  return value;
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
