/**
 * @mechanic buddy-log-store
 * @responsibility Persist one PR's buddy conversation and fix list, so a reload or a server restart resumes them.
 * @hides The `<project>/.limnos/reviews/<run-id>/<pr-key>/` layout, one folder per PR under its stable key (`<repo>` for a repo's first PR, `<repo>:<n>` for a later slice's; a folder of the older one-review-per-repo layout is thus the repo's first PR's): `conversation.json` (the entries and the agent session id), `fixes.json` (the PR id, repo and title, the fixes, the done flag and the next fix number) and `fixes.md` (the markdown a rerun gets), plus `<run-id>/run-fixes.md` (every PR's list in one), each written to a temp file and renamed so a reader never sees half of one, and URL-encoding run ids and keys into folder names, and refusing a file of a newer `formatVersion`. dyffle's comments of the PR live next to them, in `dyffle/` (review-comments).
 * @interface load(runId, key) → saved buddy log (empty when there is none); saveConversation(…), saveFixes(runId, key, fixes, owner); fixesFile(runId, key) → the path of `fixes.md`; saveRunFixes(runId, markdown) → the path of `run-fixes.md`.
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

/** The folder of one PR's review (`<reviews>/<run-id>/<pr-key>/`, the PR's stable key), names URL-encoded. */
export function prReviewFolder(dir: string, runId: string, key: string): string {
  return join(dir, encodeURIComponent(runId), encodeURIComponent(key));
}

/** Which PR a fix list is of, as `fixes.json` and `fixes.md` say it. */
export interface FixesOwner {
  readonly pr: string;
  readonly repo: string;
  readonly title: string;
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

/** Where buddy logs live, by run and PR key. An interface, so the buddy can be tested in memory. */
export interface BuddyLogStore {
  load(runId: string, key: string): Promise<SavedBuddyLog>;
  saveConversation(runId: string, key: string, conversation: SavedConversation): Promise<void>;
  saveFixes(runId: string, key: string, fixes: SavedFixes, owner: FixesOwner): Promise<void>;
  /** The absolute path of a PR's `fixes.md`, when the store keeps files. */
  fixesFile?(runId: string, key: string): string;
  /** Writes the run's combined fix list (`run-fixes.md`) and answers its path, when the store keeps files. */
  saveRunFixes?(runId: string, markdown: string): Promise<string>;
}

export const EMPTY_LOG: SavedBuddyLog = { conversation: { entries: [] }, fixes: { fixes: [], done: false, nextFix: 1 } };

/** Buddy logs as files under the project (see {@link REVIEWS_DIR}). */
export class FileBuddyLogStore implements BuddyLogStore {
  private readonly markdown = new FixListMarkdown();

  constructor(public readonly dir: string) {}

  public folder(runId: string, key: string): string {
    return prReviewFolder(this.dir, runId, key);
  }

  public fixesFile(runId: string, key: string): string {
    return join(this.folder(runId, key), 'fixes.md');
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
  public async load(runId: string, key: string): Promise<SavedBuddyLog> {
    const folder = this.folder(runId, key);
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

  public async saveConversation(runId: string, key: string, conversation: SavedConversation): Promise<void> {
    await this.write(runId, key, 'conversation.json', JSON.stringify({ formatVersion: FORMAT_VERSION, ...conversation }, null, 2));
  }

  public async saveFixes(runId: string, key: string, fixes: SavedFixes, owner: FixesOwner): Promise<void> {
    await this.write(runId, key, 'fixes.json', JSON.stringify({ formatVersion: FORMAT_VERSION, runId, pr: owner.pr, repo: owner.repo, title: owner.title, ...fixes }, null, 2));
    await this.write(runId, key, 'fixes.md', this.markdown.render({ runId, title: owner.title, fixes: fixes.fixes, done: fixes.done }));
  }

  private async write(runId: string, key: string, name: string, text: string): Promise<void> {
    const folder = this.folder(runId, key);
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

  public load(runId: string, key: string): Promise<SavedBuddyLog> {
    return Promise.resolve(this.logs.get(`${runId}/${key}`) ?? EMPTY_LOG);
  }

  public saveConversation(runId: string, key: string, conversation: SavedConversation): Promise<void> {
    const id = `${runId}/${key}`;
    this.logs.set(id, { ...this.logs.get(id) ?? EMPTY_LOG, conversation });
    return Promise.resolve();
  }

  public saveFixes(runId: string, key: string, fixes: SavedFixes): Promise<void> {
    const id = `${runId}/${key}`;
    this.logs.set(id, { ...this.logs.get(id) ?? EMPTY_LOG, fixes });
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
