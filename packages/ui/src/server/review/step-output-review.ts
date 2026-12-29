/**
 * @mechanic step-output-review
 * @responsibility Keep the user's review of each step's outputs (line comments, the overall comment and the viewed marks) and give it to the Review Buddy as text.
 * @hides The `output-review.json` file in the step subject's review folder (buddy-log-store's layout), written atomically and refusing a newer formatVersion; stamping a viewed mark with the hash step-review reports now, never one the browser sends; refusing a line comment on an output that isn't md or summary, or on a line past its end; carrying viewed marks over from the parent run's review for outputs whose hash is unchanged (q6); counting viewed outputs; telling listeners which step changed; and the comment wording for the buddy (`about scope.md:42 · <comment>`).
 * @interface read(run, step) → output review; addComment(run, step, {output, line, text}) / updateComment(run, step, id, text) / removeComment(run, step, id) / setOverall(run, step, text) / setViewed(run, step, output, viewed) → the output review; viewedCounts(run) → per step viewed of present; promptText(run, step) → text for the buddy ('' for none); subscribe(listener) → stop.
 * @invariant A viewed mark counts only while its hash equals the output's current hash (r33).
 * @invariant Line comments exist only on md and summary outputs.
 * @dependsOn buddy-log-store, step-review, review-subject, output-review
 * @rejected Storing output comments in dyffle's review format through review-comments: dyffle's reader anchors comments to files of a code index and stamps a PR head; outputs are neither, and the frame that saves dyffle reviews isn't on screen for an output.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Engine } from '@limnos/engine';
import { COMMENTABLE_OUTPUT_TYPES, subjectKey } from '../../contract/ui-api-contract.js';
import type { OutputCommentBody, OutputLineComment, OutputReview, StepReviewList, StepReviewNode } from '../../contract/ui-api-contract.js';
import { NewerFormatError, writeAtomically } from '../buddy/buddy-log-store.js';
import type { BuddyLogStore } from '../buddy/buddy-log-store.js';
import type { StepReview } from './step-review.js';

const FILE = 'output-review.json';
const FORMAT_VERSION = 1;
/** How far up the parent chain viewed marks are looked for. */
const MAX_ANCESTORS = 32;

/** A viewed mark: viewed at `hash`, or explicitly taken back (so a parent's mark no longer carries over). */
type ViewedMark = { readonly viewed: true; readonly hash: string; readonly at: string } | { readonly viewed: false; readonly at: string };

/**
 * @entity output-review
 * @holds The user's review of one step's outputs (`output-review.json`, formatVersion 1): line comments (id, output name, 1-based source line, text, time), one overall comment of the step, and per output name a viewed mark with the output hash it was set on.
 * @invariant Line comments are only on md and summary outputs, on a line the output has.
 * @invariant A viewed mark counts only while its hash equals the output's current hash.
 * @dependsOn review-subject, output-spec
 */
export interface SavedOutputReview {
  readonly comments: readonly OutputLineComment[];
  readonly overall: string;
  readonly viewed: Readonly<Record<string, ViewedMark>>;
  /** The number the next comment id gets, so a removed comment's id is never reused. */
  readonly nextComment: number;
}

const EMPTY: SavedOutputReview = { comments: [], overall: '', viewed: {}, nextComment: 1 };

/** Where step reviews are kept: the subject's folder (buddy-log-store's layout), and its fix list for the counts. */
export type OutputReviewFolders = Pick<BuddyLogStore, 'load'> & { folder(runId: string, key: string): string };

/** What step-output-review reads of step-review: the list, an output's text and type, and its current hash. */
export type OutputSource = Pick<StepReview, 'list' | 'output' | 'hashOf'>;

/** The engine reads: a run's parent (q6) and its nodes' output files (the comment wording). */
export type OutputReviewEngine = Pick<Engine, 'getRun'>;

/** A request the review refuses: an output that takes no comments, a line it doesn't have, an unknown comment. */
export class OutputReviewRefused extends Error {}

/** Which step's review changed. */
export interface OutputReviewChange {
  readonly runId: string;
  readonly path: string;
}

export type OutputReviewListener = (change: OutputReviewChange) => void;

export class StepOutputReview {
  private readonly listeners = new Set<OutputReviewListener>();
  /** One write at a time per step file, so concurrent edits don't lose each other. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly folders: OutputReviewFolders,
    private readonly outputs: OutputSource,
    private readonly engine: OutputReviewEngine,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public subscribe(listener: OutputReviewListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** The step's review: its comments, its overall comment and the outputs whose viewed mark holds now. */
  public async read(runId: string, path: string): Promise<OutputReview> {
    const saved = await this.load(runId, path);
    const marks = await this.marks(runId, path);
    const viewed: string[] = [];
    for (const [name, hash] of Object.entries(marks)) {
      if (hash !== undefined && hash === await this.outputs.hashOf(runId, path, name)) {
        viewed.push(name);
      }
    }
    return { path, comments: saved.comments, overall: saved.overall, viewed };
  }

  public async addComment(runId: string, path: string, body: OutputCommentBody): Promise<OutputReview> {
    const output = await this.outputs.output(runId, path, body.output);
    if (output === undefined) {
      throw new OutputReviewRefused(`${path} has no output ${body.output}`);
    }
    if (output.tooLarge !== undefined) {
      throw new OutputReviewRefused(`${body.output} is too large to show (${output.tooLarge.bytes} bytes); it takes no line comments`);
    }
    if (!COMMENTABLE_OUTPUT_TYPES.includes(output.type)) {
      throw new OutputReviewRefused(`${body.output} is ${output.type}; only md and summary outputs take line comments`);
    }
    const lines = lineCount(output.text);
    if (!Number.isInteger(body.line) || body.line < 1 || body.line > lines) {
      throw new OutputReviewRefused(`${body.output} has lines 1 to ${lines}; there is no line ${body.line}`);
    }
    const text = body.text.trim();
    if (text === '') {
      throw new OutputReviewRefused('a comment needs text');
    }
    return this.change(runId, path, saved => {
      const at = this.now().toISOString();
      const comment: OutputLineComment = { id: `c${saved.nextComment}`, output: body.output, line: body.line, text, createdAt: at, updatedAt: at };
      return { ...saved, comments: [...saved.comments, comment], nextComment: saved.nextComment + 1 };
    });
  }

  public updateComment(runId: string, path: string, id: string, text: string): Promise<OutputReview> {
    const trimmed = text.trim();
    if (trimmed === '') {
      return Promise.reject(new OutputReviewRefused('a comment needs text'));
    }
    return this.change(runId, path, saved => {
      if (!saved.comments.some(c => c.id === id)) {
        throw new OutputReviewRefused(`${path} has no comment ${id}`);
      }
      const at = this.now().toISOString();
      return { ...saved, comments: saved.comments.map(c => c.id === id ? { ...c, text: trimmed, updatedAt: at } : c) };
    });
  }

  public removeComment(runId: string, path: string, id: string): Promise<OutputReview> {
    return this.change(runId, path, saved => {
      if (!saved.comments.some(c => c.id === id)) {
        throw new OutputReviewRefused(`${path} has no comment ${id}`);
      }
      return { ...saved, comments: saved.comments.filter(c => c.id !== id) };
    });
  }

  public setOverall(runId: string, path: string, text: string): Promise<OutputReview> {
    return this.change(runId, path, saved => ({ ...saved, overall: text.trim() }));
  }

  /** Marks an output viewed at the hash step-review reports now (r33), or takes the mark back. */
  public async setViewed(runId: string, path: string, output: string, viewed: boolean): Promise<OutputReview> {
    const hash = viewed ? await this.outputs.hashOf(runId, path, output) : undefined;
    if (viewed && hash === undefined) {
      throw new OutputReviewRefused(`${path} has no output ${output} to mark viewed`);
    }
    return this.change(runId, path, saved => {
      const at = this.now().toISOString();
      const mark: ViewedMark = hash !== undefined ? { viewed: true, hash, at } : { viewed: false, at };
      return { ...saved, viewed: { ...saved.viewed, [output]: mark } };
    });
  }

  /** Per listed step (storage path): its outputs viewed at their current hash, of those that exist and are within the shown limit. */
  public async viewedCounts(runId: string): Promise<Map<string, { viewed: number; present: number }>> {
    const counts = new Map<string, { viewed: number; present: number }>();
    const list = await this.outputs.list(runId);
    if (list === undefined) {
      return counts;
    }
    for (const node of nodesOf(await this.annotate(list))) {
      const present = node.outputs.filter(o => o.exists && o.tooLarge === undefined);
      counts.set(node.path, { viewed: present.filter(o => o.viewed).length, present: present.length });
    }
    return counts;
  }

  /** The list with each output's viewed mark and comment count, each step's fix count and the run's progress. */
  public async annotate(list: StepReviewList): Promise<StepReviewList> {
    let viewed = 0;
    const annotateNode = async (node: StepReviewNode): Promise<StepReviewNode> => {
      const saved = await this.load(list.runId, node.path);
      const marks = await this.marks(list.runId, node.path);
      const log = await this.folders.load(list.runId, subjectKey({ kind: 'step', path: node.path }));
      const outputs = node.outputs.map(output => {
        const holds = output.exists && output.hash !== undefined && marks[output.name] === output.hash;
        viewed += holds ? 1 : 0;
        return { ...output, viewed: holds, comments: saved.comments.filter(c => c.output === output.name).length };
      });
      return { ...node, outputs, fixes: log.fixes.fixes.length };
    };
    const entries: StepReviewList['entries'][number][] = [];
    for (const entry of list.entries) {
      if (entry.type === 'node') {
        entries.push(await annotateNode(entry));
        continue;
      }
      const slices = [];
      for (const slice of entry.slices) {
        const nodes = [];
        for (const node of slice.nodes) {
          nodes.push(await annotateNode(node));
        }
        slices.push({ ...slice, nodes });
      }
      entries.push({ ...entry, slices });
    }
    return { ...list, entries, progress: { viewed, present: list.progress.present } };
  }

  /** The step's review as the buddy reads it: the overall comment, then each line comment; '' when there is none. */
  public async promptText(runId: string, path: string): Promise<string> {
    const saved = await this.load(runId, path);
    const files = (await this.engine.getRun(runId))?.steps.find(node => node.path === path)?.outputs ?? {};
    const lines: string[] = [];
    if (saved.overall !== '') {
      lines.push(`overall · ${saved.overall}`);
    }
    for (const comment of [...saved.comments].sort((a, b) => a.output.localeCompare(b.output) || a.line - b.line)) {
      const file = files[comment.output];
      lines.push(`about ${file !== undefined ? basename(file) : comment.output}:${comment.line} · ${comment.text}`);
    }
    return lines.join('\n');
  }

  /**
   * The hash each output's effective viewed mark was set at: this run's own mark, else (q6) the
   * parent run's effective mark, up the chain. A mark taken back stops the chain for that output.
   */
  private async marks(runId: string, path: string): Promise<Record<string, string | undefined>> {
    const marks: Record<string, string | undefined> = {};
    const settled = new Set<string>();
    const seen = new Set<string>();
    let current: string | undefined = runId;
    for (let depth = 0; current !== undefined && depth < MAX_ANCESTORS && !seen.has(current); depth++) {
      seen.add(current);
      const saved = current === runId ? await this.load(current, path) : await this.loadQuietly(current, path);
      for (const [name, mark] of Object.entries(saved.viewed)) {
        if (!settled.has(name)) {
          settled.add(name);
          marks[name] = mark.viewed ? mark.hash : undefined;
        }
      }
      current = (await this.engine.getRun(current))?.run.parent;
    }
    return marks;
  }

  private change(runId: string, path: string, edit: (saved: SavedOutputReview) => SavedOutputReview): Promise<OutputReview> {
    const file = this.file(runId, path);
    const queued = (this.queues.get(file) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const next = edit(await this.load(runId, path));
      await mkdir(this.folder(runId, path), { recursive: true });
      await writeAtomically(file, JSON.stringify({ formatVersion: FORMAT_VERSION, runId, path, ...next }, null, 2));
    });
    this.queues.set(file, queued);
    return queued.then(async () => {
      for (const listener of this.listeners) {
        listener({ runId, path });
      }
      return this.read(runId, path);
    });
  }

  /** The saved review; empty when there is none. A newer formatVersion is refused (a newer limnos wrote it). */
  private async load(runId: string, path: string): Promise<SavedOutputReview> {
    const file = this.file(runId, path);
    let value: unknown;
    try {
      value = JSON.parse(await readFile(file, 'utf8')) as unknown;
    } catch {
      return EMPTY;
    }
    if (typeof value !== 'object' || value === null) {
      return EMPTY;
    }
    const raw = value as Record<string, unknown>;
    const version = raw['formatVersion'];
    if (typeof version === 'number' && version > FORMAT_VERSION) {
      throw new NewerFormatError(`${file} has formatVersion ${version}; this limnos reads up to ${FORMAT_VERSION}. Update limnos to open this review.`);
    }
    return {
      comments: Array.isArray(raw['comments']) ? raw['comments'] as OutputLineComment[] : [],
      overall: typeof raw['overall'] === 'string' ? raw['overall'] : '',
      viewed: typeof raw['viewed'] === 'object' && raw['viewed'] !== null ? raw['viewed'] as Record<string, ViewedMark> : {},
      nextComment: typeof raw['nextComment'] === 'number' ? raw['nextComment'] : 1,
    };
  }

  /** A parent's review: one this server can't read carries nothing over, rather than blocking the child's. */
  private async loadQuietly(runId: string, path: string): Promise<SavedOutputReview> {
    try {
      return await this.load(runId, path);
    } catch {
      return EMPTY;
    }
  }

  private folder(runId: string, path: string): string {
    return this.folders.folder(runId, subjectKey({ kind: 'step', path }));
  }

  private file(runId: string, path: string): string {
    return join(this.folder(runId, path), FILE);
  }
}

function nodesOf(list: StepReviewList): StepReviewNode[] {
  return list.entries.flatMap(entry => entry.type === 'node' ? [entry] : entry.slices.flatMap(slice => slice.nodes));
}

/** The lines of a text, a final newline ending the last line rather than starting another. */
function lineCount(text: string): number {
  if (text === '') {
    return 0;
  }
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}
