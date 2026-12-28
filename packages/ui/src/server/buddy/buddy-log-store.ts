/**
 * @mechanic buddy-log-store
 * @responsibility Persist one review subject's buddy conversation and fix list, so a reload or a server restart resumes them.
 * @hides The `<project>/.limnos/reviews/<run-id>/` layout: a folder per subject under its subject key's folder segment (review-subject): `<pr-key>/` for a PR exactly as today (`<repo>` for a repo's first PR, `<repo>:<n>` for a later slice's; a folder of the older one-review-per-repo layout is thus the repo's first PR's) and `~steps/<storage path, URL-encoded as one segment>/` for a step; in each, `conversation.json` (the entries and the agent session id), `fixes.json` (the subject, its title, the fixes, the done flag and the next fix number) and `fixes.md`, and a step's `output-review.json` beside them (step-output-review); plus `<run-id>/run-fixes.md` (every started subject's list in one); listing a run's started subjects; each written to a temp file and renamed, URL-encoding run ids and keys, and refusing a file of a newer `formatVersion`. dyffle's comments of a PR live in its `dyffle/` (review-comments).
 * @interface load(runId, subject) → saved buddy log (empty when there is none); saveConversation(…), saveFixes(runId, subject, fixes, owner); subjects(runId) → the subjects with a saved log; folder(runId, subject); fixesFile(runId, subject) → the path of `fixes.md`; saveRunFixes(runId, markdown) → the path of `run-fixes.md`.
 * @dependsOn ui-api-contract, review-fix-list, review-subject
 * @rejected Storing it in the run's folder: `runs/` is the engine's layout and its contract (AGENTS.md); a review is the UI's.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSubjectKey, subjectFolder, subjectOfFolder } from '../../contract/ui-api-contract.js';
import type { BuddyEntry, ReviewFix, SubjectRef } from '../../contract/ui-api-contract.js';
import { FixListMarkdown } from './fix-list.js';

/** The reviews folder, relative to the project root (next to `.limnos/review-cache`). */
export const REVIEWS_DIR = '.limnos/reviews';
const FORMAT_VERSION = 1;

/**
 * The folder of one subject's review under `<reviews>/<run-id>/`, by its subject key: review-subject
 * names the segments (a PR's stable key as one segment, as before; `~steps/<path>` for a step).
 */
export function reviewFolder(dir: string, runId: string, key: string): string {
  const subject = parseSubjectKey(key);
  return join(dir, encodeURIComponent(runId), ...subject === undefined ? [encodeURIComponent(key)] : subjectFolder(subject));
}

/** The folder of one PR's review (`<reviews>/<run-id>/<pr-key>/`, the PR's stable key), names URL-encoded. */
export function prReviewFolder(dir: string, runId: string, key: string): string {
  return reviewFolder(dir, runId, key);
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

/**
 * Where buddy logs live, by run and subject key (a PR's stable key, or a step's `~steps/<path>`,
 * see review-subject). An interface, so the buddy can be tested in memory.
 */
export interface BuddyLogStore {
  /** The subjects of a run with a saved log (a conversation or a fix list), PRs and steps in no particular order. */
  subjects(runId: string): Promise<SubjectRef[]>;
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
    return reviewFolder(this.dir, runId, key);
  }

  /** Walks the run's folder two levels down (a PR's folder, `~steps/<path>`), keeping the subjects' folders that hold a log. */
  public async subjects(runId: string): Promise<SubjectRef[]> {
    const runDir = join(this.dir, encodeURIComponent(runId));
    const found: SubjectRef[] = [];
    for (const first of await folders(runDir)) {
      for (const segments of [[first], ...(await folders(join(runDir, first))).map(second => [first, second])]) {
        const subject = subjectOfFolder(segments);
        if (subject !== undefined && await hasLog(join(runDir, ...segments))) {
          found.push(subject);
        }
      }
    }
    return found;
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

const LOG_FILES = ['conversation.json', 'fixes.json'];

async function folders(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch {
    return [];
  }
}

async function hasLog(folder: string): Promise<boolean> {
  try {
    const names = await readdir(folder);
    return LOG_FILES.some(name => names.includes(name));
  } catch {
    return false;
  }
}

/** Writes to a temp file and renames it, so a reader never sees half of one. */
export async function writeAtomically(path: string, text: string): Promise<void> {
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

  public subjects(runId: string): Promise<SubjectRef[]> {
    const prefix = `${runId}/`;
    return Promise.resolve([...this.logs.keys()]
      .filter(id => id.startsWith(prefix))
      .map(id => parseSubjectKey(id.slice(prefix.length)))
      .filter(subject => subject !== undefined));
  }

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
