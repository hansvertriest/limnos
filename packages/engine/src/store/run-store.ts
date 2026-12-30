/**
 * @mechanic run-store
 * @responsibility Be the only reader and writer of the documented `runs/<id>/` layout.
 * @hides A repository (Repository pattern) over the file system. Hides the folder layout, file names, formatVersion, reserving a run id (a fresh 3-hex suffix per attempt, an exclusive folder create, retried on a clash; the id's format and validity are run-id's), atomic writes (write-then-rename so a crash never leaves a half file), the pipeline/context/input snapshot, the `extra-context/` folder (per run that added entries, each text as its own `note-<n>.md` and copies of its files; each entry's target recorded in run.json), transcript appends, copying a reused node from a parent run, seeding a patched node's output dir with copies of its previous outputs, scratch stores (a temporary folder for dry runs that reads existing runs from the real one), the pause request file and the claim file (`claim.json`, created exclusively), the optional `warnings` of a node and `stepWarnings` of a run (written one after another within this store's process, so a later write of the run record by the executing process never drops them; kept with a copied node). Layout version 4: it writes 4 and still reads 3, 2 and 1; a v3 or v2 run reads with every entry untargeted (its shared `note.md` as one text entry) and, written back as v2 or v3, keeps its extra context as stored; a v1 run as a reforge without extra context. Run lists are ordered by recorded start time, newest first, never by id.
 * @interface createRun(slug?) → run id + folders (the slug-first format with a slug, the old format without); writePauseRequest(id, { after? }) / readPauseRequest(id) → pause-request | none / removePauseRequest(id); create/read/removeClaim(id) (an exclusive create); snapshot(pipeline files, inputs, root); snapshotExtraContext(bound entries) → stored entries; readExtraContext(id) → entries with their text; write/read run, step-run, refs; appendStepWarning(id, entry); nodeDirs(step-path) → output and context dirs; appendTranscript / appendLog / appendEvent; copyNode(parent, run, step-path) → the node's state with its paths moved into the run; seedOutputs(previous result, run, step-path) → copies of a patched node's previous outputs in its output dir; listRuns(filter) → summaries newest first by start time, each with its pending pause request and step-warning count; readOutput, readTranscript; readLog(id, step-path, stream) → a command's stdout or stderr; readContext(id, step-path) → the files in the node's context folder with their labels; nodeFiles(id, step-run) → where its outputs, transcript, logs and context files are, unread; scratch() → a scratch store and its dispose().
 * @dependsOn run, step-run, refs, step-path-codec, pipeline, engine-event, validation-error, extra-context, pause-request, run-id
 * @rejected Each component writing its own files: the layout is a public contract, and scattered writers break it silently.
 * @invariant The layout it writes is exactly the documented one; a layout change bumps formatVersion.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { EngineEvent, LogStream } from '../events/engine-event.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { BoundExtraContext, ExtraContextEntry, ExtraContextItem } from '../run/extra-context.js';
import type { Refs } from '../run/refs.js';
import { formatRunId, isRunId } from '../run/run-id.js';
import { READABLE_FORMAT_VERSIONS, RUN_FORMAT_VERSION, summarize } from '../run/run.js';
import type { PauseRequest } from '../run/pause-request.js';
import type { InputValue, Run, RunClaim, RunSummary, StepWarning } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';

/** The folders of one node. */
export interface NodeDirs {
  readonly dir: string;
  /** Declared outputs live here (`out/`). */
  readonly out: string;
  /** Context files the engine writes for the node (`context/`). */
  readonly context: string;
}

/** A file or text input as the input binder resolved it, before it is copied into the run. */
export type BoundInput =
  | { readonly type: 'text'; readonly value: string }
  | {
    readonly type: 'file';
    /** The file to copy. */
    readonly source: string;
    /** Where the value first came from, when `source` is an earlier run's copy (a rerun); recorded as the input's source. */
    readonly origin?: string;
  };

export interface RunFilter {
  readonly pipeline?: string;
  readonly limit?: number;
}

/** One line of a node's transcript (`transcript.jsonl`). */
export type TranscriptEntry =
  | { readonly type: 'log'; readonly stream: LogStream; readonly text: string }
  | { readonly type: 'message'; readonly role: 'assistant' | 'tool'; readonly text: string };

/** One file the engine wrote into a node's `context/` folder, with the label the agent saw it under. */
export interface ContextFile {
  readonly label: string;
  readonly path: string;
  readonly text: string;
}

/**
 * Where a node's files are on disk, without reading them: its recorded outputs by name, its
 * transcript, its two logs and the files of its `context/` folder with their labels. The
 * transcript and log paths are where they would be; they may not exist.
 */
export interface NodeFiles {
  readonly outputs: Readonly<Record<string, string>>;
  readonly transcript: string;
  readonly logs: Readonly<Record<LogStream, string>>;
  readonly context: readonly Omit<ContextFile, 'text'>[];
}

/** Thrown when a run folder was written by a format this engine doesn't know. */
export class UnknownFormatError extends Error {}

const RUN_FILE = 'run.json';
const EVENTS_FILE = 'events.jsonl';
const REFS_FILE = 'refs.json';
const PAUSE_REQUEST_FILE = 'pause-request.json';
const CLAIM_FILE = 'claim.json';
const STATUS_FILE = 'status.json';
const TRANSCRIPT_FILE = 'transcript.jsonl';
const STEPS_DIR = 'steps';
const PIPELINE_DIR = 'pipeline';
const PIPELINE_FILE = 'pipeline.yaml';
/** The pipeline file of a run's snapshot, relative to its snapshot folder. */
export const SNAPSHOT_PIPELINE_FILE = PIPELINE_FILE;
const EXTRA_CONTEXT_DIR = 'extra-context';
/** A text's file (`note-<n>.md`), and a v2 run's shared `note.md`: names a copied file never takes. */
const NOTE_FILE = /^note(?:-\d+)?\.md$/;
/** Separated the texts of one run in a v2 `note.md`. */
const NOTE_SEPARATOR = '\n\n---\n\n';
const ID_ATTEMPTS = 20;
/** What belongs to a node itself; a stack's slice folders are nodes of their own. */
const NODE_ENTRIES = [STATUS_FILE, TRANSCRIPT_FILE, 'stdout.log', 'stderr.log', 'out', 'context'];

/**
 * A throwaway store for a dry run (a rerun preview): the runs it creates live in a temporary
 * folder outside `runs/`, every other run id (the parent, its ancestors) is read from the real
 * runs folder. `dispose` removes the temporary folder and everything in it.
 */
export interface ScratchRunStore {
  readonly store: RunStore;
  /** The temporary folder that holds the scratch runs. */
  readonly dir: string;
  dispose(): Promise<void>;
}

export class RunStore {
  /** Scratch stores only: the ids this store created, which live in `runsDir`; any other id lives in `readsFrom`. */
  private readonly own = new Set<string>();
  /** The pending `run.json` write of each run, so writes of one run happen one after another. */
  private readonly runWrites = new Map<string, Promise<void>>();

  constructor(
    private readonly runsDir: string,
    private readonly now: () => Date = () => new Date(),
    private readonly readsFrom?: string,
  ) {}

  /**
   * Makes a scratch store over this one: new runs go to a temporary folder, existing runs are read
   * from this store's folder and never written. Nothing it creates ends up in `runs/`.
   */
  public async scratch(): Promise<ScratchRunStore> {
    const dir = await mkdtemp(join(tmpdir(), 'limnos-scratch-'));
    return {
      store: new RunStore(dir, this.now, this.runsDir),
      dir,
      dispose: () => rm(dir, { recursive: true, force: true }),
    };
  }

  // ---- runs ----------------------------------------------------------------------------------

  /**
   * Reserves a new run id and creates its folder: `checkout-v2-20261230-1412-a3f` named after the
   * scoping doc's slug, or `20261223-1412-a3f` without one.
   */
  public async createRun(slug?: string): Promise<string> {
    await mkdir(this.runsDir, { recursive: true });
    for (let attempt = 0; attempt < ID_ATTEMPTS; attempt++) {
      const id = formatRunId(slug, this.now(), randomBytes(2).toString('hex').slice(0, 3));
      try {
        if (this.readsFrom !== undefined) {
          this.own.add(id);
        }
        await mkdir(this.runDir(id));
        return id;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
      }
    }
    throw new Error('could not reserve a run id');
  }

  /** Removes a run folder that never got going (setup failed before its first event). */
  public async removeRun(id: string): Promise<void> {
    await rm(this.runDir(id), { recursive: true, force: true });
  }

  /** Whether `id` has the run id format; anything else is no run (and no path under `runs/`). */
  public static isRunId(id: string): boolean {
    return isRunId(id);
  }

  /** The run's folder. Throws for a string that is not a run id, so it can't name a path elsewhere. */
  public runDir(id: string): string {
    if (!RunStore.isRunId(id)) {
      throw new Error(`\`${id}\` is not a run id`);
    }
    return join(this.readsFrom === undefined || this.own.has(id) ? this.runsDir : this.readsFrom, id);
  }

  /** The run workspace (`workspace/`), which holds a worktree per repo. */
  public workspaceDir(id: string): string {
    return join(this.runDir(id), 'workspace');
  }

  /** The pipeline snapshot folder; the snapshot loads from here like a project root. */
  public snapshotDir(id: string): string {
    return join(this.runDir(id), PIPELINE_DIR);
  }

  /** Path of a referenced pipeline file (instructions, `file:` context) in the snapshot. */
  public snapshotFile(id: string, file: string): string {
    return this.inside(this.snapshotDir(id), file);
  }

  /**
   * Copies the pipeline file and every file it references into `pipeline/`, and file inputs into
   * `inputs/<name><ext>`. Returns the input values with their copies.
   */
  public async snapshot(
    id: string,
    pipeline: Pipeline,
    projectRoot: string,
    inputs: Readonly<Record<string, BoundInput>>,
  ): Promise<Record<string, InputValue>> {
    const snapshot = this.snapshotDir(id);
    await copyInto(pipeline.sourceFile, join(snapshot, PIPELINE_FILE));
    for (const file of pipeline.referencedFiles) {
      await copyInto(resolve(projectRoot, file), this.inside(snapshot, file));
    }
    const values: Record<string, InputValue> = {};
    for (const [name, input] of Object.entries(inputs)) {
      if (input.type === 'text') {
        values[name] = input;
        continue;
      }
      const copy = join(this.runDir(id), 'inputs', `${name}${extname(input.source)}`);
      await copyInto(input.source, copy);
      values[name] = { type: 'file', source: input.origin ?? input.source, path: copy };
    }
    return values;
  }

  /**
   * Copies extra context into `extra-context/<added-by>/`: each text a run added gets its own
   * `note-<n>.md` (numbered from 1 per run that added it), its files keep their names (a clash
   * gets a number prefix). Targets are kept as they are. An entry without `addedBy` is this run's.
   * Returns the stored entries in the same order.
   */
  public async snapshotExtraContext(id: string, bound: readonly BoundExtraContext[]): Promise<ExtraContextEntry[]> {
    const root = join(this.runDir(id), EXTRA_CONTEXT_DIR);
    const entries = bound.map(entry => ({ ...entry, addedBy: entry.addedBy ?? id }));
    const notes = new Map<string, number>();
    const taken = new Set<string>();
    const stored: ExtraContextEntry[] = [];
    for (const entry of entries) {
      const target = entry.target !== undefined ? { target: entry.target } : {};
      if (entry.kind === 'text') {
        const n = (notes.get(entry.addedBy) ?? 0) + 1;
        notes.set(entry.addedBy, n);
        const file = this.inside(root, join(entry.addedBy, `note-${n}.md`));
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, `${entry.note}\n`);
        stored.push({ kind: 'text', addedBy: entry.addedBy, note: entry.note, path: file, ...target });
        continue;
      }
      let name = basename(entry.source);
      for (let n = 2; NOTE_FILE.test(name) || taken.has(join(entry.addedBy, name)); n++) {
        name = `${n}-${basename(entry.source)}`;
      }
      taken.add(join(entry.addedBy, name));
      const copy = this.inside(root, join(entry.addedBy, name));
      await copyInto(entry.from, copy);
      stored.push({ kind: 'file', addedBy: entry.addedBy, source: entry.source, path: copy, ...target });
    }
    return stored;
  }

  /** The run's extra context with each entry's text, or undefined if there is no such run. */
  public async readExtraContext(id: string): Promise<ExtraContextItem[] | undefined> {
    const run = await this.readRun(id);
    if (run === undefined) {
      return undefined;
    }
    const items: ExtraContextItem[] = [];
    for (const entry of run.extraContext) {
      const text = entry.kind === 'text' ? entry.note : await readText(entry.path);
      items.push({ entry, ...text !== undefined ? { text } : {} });
    }
    return items;
  }

  /**
   * Writes `run.json`. A v2 or v3 run written back as it is (orphan recovery, a cancel) keeps its
   * extra context as stored: the read merged its shared `note.md` texts, which can't be split again.
   */
  public async writeRun(run: Run): Promise<void> {
    await this.serialized(run.id, async () => {
      const file = join(this.runDir(run.id), RUN_FILE);
      const stored = await readJson<Run>(file).catch(() => undefined);
      const legacy = run.formatVersion === 2 || run.formatVersion === 3;
      const { stepWarnings: given, ...rest } = run;
      // The stored list wins: appendStepWarning adds to it, so a run record held in memory never drops a warning.
      const stepWarnings = stored?.stepWarnings ?? given;
      await writeJsonAtomic(file, {
        ...rest,
        ...legacy && stored?.extraContext !== undefined ? { extraContext: stored.extraContext } : {},
        ...stepWarnings !== undefined && stepWarnings.length > 0 ? { stepWarnings } : {},
      });
    });
  }

  /** Adds a step's own warning to `run.json`'s `stepWarnings`, keeping everything else as stored. */
  public async appendStepWarning(id: string, warning: StepWarning): Promise<void> {
    await this.serialized(id, async () => {
      const file = join(this.runDir(id), RUN_FILE);
      const stored = await readJson<Run>(file);
      if (stored === undefined) {
        throw new Error(`run ${id} has no run.json`);
      }
      await writeJsonAtomic(file, { ...stored, stepWarnings: [...stored.stepWarnings ?? [], warning] });
    });
  }

  /**
   * Runs this store's writes of one run's `run.json` one after another, so a read-modify-write never
   * loses another write of this process. It is no lock across processes: that is enough because only
   * the process executing a run writes its `run.json` while it runs.
   */
  private serialized(id: string, write: () => Promise<void>): Promise<void> {
    const before = this.runWrites.get(id) ?? Promise.resolve();
    const next = before.then(write, write);
    const settled = next.catch(() => undefined);
    this.runWrites.set(id, settled);
    void settled.then(() => {
      if (this.runWrites.get(id) === settled) {
        this.runWrites.delete(id);
      }
    });
    return next;
  }

  /** The run record, or undefined if there is no such run (or `id` is no run id). Throws for a format it doesn't know. */
  public async readRun(id: string): Promise<Run | undefined> {
    if (!RunStore.isRunId(id)) {
      return undefined;
    }
    const run = await readJson<Run>(join(this.runDir(id), RUN_FILE));
    if (run === undefined) {
      return undefined;
    }
    if (!READABLE_FORMAT_VERSIONS.includes(run.formatVersion)) {
      throw new UnknownFormatError(`run ${id} has format version ${String(run.formatVersion)}; this engine reads versions ${READABLE_FORMAT_VERSIONS.join(', ')}`);
    }
    return upgrade(run);
  }

  /** Summaries of every readable run, newest first. */
  public async listRuns(filter: RunFilter = {}): Promise<RunSummary[]> {
    let ids: string[];
    try {
      ids = await readdir(this.runsDir);
    } catch {
      return [];
    }
    const runs: Run[] = [];
    for (const id of ids) {
      try {
        const run = await this.readRun(id);
        if (run !== undefined && (filter.pipeline === undefined || run.pipeline === filter.pipeline)) {
          runs.push(run);
        }
      } catch {
        continue;
      }
    }
    // Newest first by start time, never by id: ids start with the doc's slug, so they don't sort in time order.
    runs.sort((x, y) => Date.parse(y.startedAt) - Date.parse(x.startedAt));
    const summaries: RunSummary[] = [];
    for (const run of runs.slice(0, filter.limit ?? runs.length)) {
      summaries.push(summarize(run, run.status === 'running' ? await this.readPauseRequest(run.id) : undefined));
    }
    return summaries;
  }

  // ---- pause requests ------------------------------------------------------------------------

  /** Asks the process that executes the run to pause: before its next node, or after the node `after` names. */
  public async writePauseRequest(id: string, request: PauseRequest): Promise<void> {
    await writeJsonAtomic(join(this.runDir(id), PAUSE_REQUEST_FILE), request);
  }

  public async readPauseRequest(id: string): Promise<PauseRequest | undefined> {
    return RunStore.isRunId(id) ? readJson<PauseRequest>(join(this.runDir(id), PAUSE_REQUEST_FILE)) : undefined;
  }

  /** Withdraws a pause request, or clears it once the run paused or ended; nothing when there is none. */
  public async removePauseRequest(id: string): Promise<void> {
    await rm(join(this.runDir(id), PAUSE_REQUEST_FILE), { force: true });
  }

  // ---- claims --------------------------------------------------------------------------------

  /**
   * Takes a run's claim: creates `claim.json` only if it doesn't exist (an exclusive create, so of
   * two processes at most one succeeds). `held` when someone holds it, `no-run` when there is no
   * such run.
   */
  public async createClaim(id: string, claim: RunClaim): Promise<'taken' | 'held' | 'no-run'> {
    if (!RunStore.isRunId(id)) {
      return 'no-run';
    }
    try {
      await writeFile(join(this.runDir(id), CLAIM_FILE), `${JSON.stringify(claim, null, 2)}\n`, { flag: 'wx' });
      return 'taken';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return 'held';
      }
      if (code === 'ENOENT') {
        return 'no-run';
      }
      throw error;
    }
  }

  /** The current claim, or undefined when nobody holds one (or it can't be read yet). */
  public async readClaim(id: string): Promise<RunClaim | undefined> {
    if (!RunStore.isRunId(id)) {
      return undefined;
    }
    try {
      return await readJson<RunClaim>(join(this.runDir(id), CLAIM_FILE));
    } catch {
      return undefined;
    }
  }

  /** Releases a run's claim; nothing when there is none. */
  public async removeClaim(id: string): Promise<void> {
    if (RunStore.isRunId(id)) {
      await rm(join(this.runDir(id), CLAIM_FILE), { force: true });
    }
  }

  // ---- refs ----------------------------------------------------------------------------------

  public async writeRefs(id: string, refs: Refs): Promise<void> {
    await writeJsonAtomic(join(this.runDir(id), REFS_FILE), refs);
  }

  public async readRefs(id: string): Promise<Refs | undefined> {
    if (!RunStore.isRunId(id)) {
      return undefined;
    }
    return readJson<Refs>(join(this.runDir(id), REFS_FILE));
  }

  // ---- nodes ---------------------------------------------------------------------------------

  /** The folders of a node (`steps/<storage path>/`), created if needed. */
  public async nodeDirs(id: string, node: string): Promise<NodeDirs> {
    const dir = this.nodeDir(id, node);
    const dirs = { dir, out: join(dir, 'out'), context: join(dir, 'context') };
    await mkdir(dirs.out, { recursive: true });
    return dirs;
  }

  public async writeStepRun(id: string, stepRun: StepRun): Promise<void> {
    await writeJsonAtomic(join(this.nodeDir(id, stepRun.path), STATUS_FILE), stepRun);
  }

  public async readStepRun(id: string, node: string): Promise<StepRun | undefined> {
    if (!RunStore.isRunId(id)) {
      return undefined;
    }
    return readJson<StepRun>(join(this.nodeDir(id, node), STATUS_FILE));
  }

  /** Every node's state, in run order. */
  public async readStepRuns(id: string): Promise<StepRun[]> {
    if (!RunStore.isRunId(id)) {
      return [];
    }
    const root = join(this.runDir(id), STEPS_DIR);
    let files: string[];
    try {
      files = (await readdir(root, { recursive: true }))
        .filter(file => basename(file) === STATUS_FILE && stepPathCodec.parseStorage(dirname(file).split(sep).join('/')).ok);
    } catch {
      return [];
    }
    const runs: StepRun[] = [];
    for (const file of files) {
      const stepRun = await readJson<StepRun>(join(root, file));
      if (stepRun !== undefined) {
        runs.push(stepRun);
      }
    }
    return runs.sort((a, b) => a.order - b.order);
  }

  /**
   * Copies a node's own files (status, transcript, logs, `out/`, `context/`) from a parent run into
   * this run, byte for byte. Returns the parent's state with its output paths moved into this run,
   * or undefined if the parent has no such node. The state is not written: the caller marks it.
   */
  public async copyNode(parentId: string, id: string, node: string): Promise<StepRun | undefined> {
    const parent = await this.readStepRun(parentId, node);
    if (parent === undefined) {
      return undefined;
    }
    const from = this.nodeDir(parentId, node);
    const to = this.nodeDir(id, node);
    await mkdir(to, { recursive: true });
    for (const entry of NODE_ENTRIES) {
      try {
        await cp(join(from, entry), join(to, entry), { recursive: true, errorOnExist: false, force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
    }
    const parentDir = this.runDir(parentId);
    const move = (path: string): string => {
      const rel = relative(parentDir, path);
      return rel.startsWith('..') || isAbsolute(rel) ? path : join(this.runDir(id), rel);
    };
    return { ...parent, outputs: Object.fromEntries(Object.entries(parent.outputs).map(([name, path]) => [name, move(path)])) };
  }

  /**
   * Seeds a patched node's output dir with copies of its previous outputs from the parent run
   * (the parent is never changed, r16). Returns the copies' paths by output name.
   */
  public async seedOutputs(previous: { readonly run: string; readonly path: string; readonly outputs: Readonly<Record<string, string>> }, id: string, node: string): Promise<Record<string, string>> {
    const from = join(this.nodeDir(previous.run, previous.path), 'out');
    const to = join(this.nodeDir(id, node), 'out');
    await mkdir(to, { recursive: true });
    try {
      await cp(from, to, { recursive: true, errorOnExist: false, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    const seeded: Record<string, string> = {};
    for (const [name, path] of Object.entries(previous.outputs)) {
      const rel = relative(from, path);
      if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) {
        seeded[name] = join(to, rel);
      }
    }
    return seeded;
  }

  /** Writes a file the engine makes for a node's context (`context/<name>`) and returns its path. */
  public async writeContextFile(id: string, node: string, name: string, content: string): Promise<string> {
    const file = this.inside(join(this.nodeDir(id, node), 'context'), name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
    return file;
  }

  /** Path of a file in a node's output dir. */
  public outputPath(id: string, node: string, file: string): string {
    return this.inside(join(this.nodeDir(id, node), 'out'), file);
  }

  /** Contents of a file in a node's output dir, or undefined if it doesn't exist. */
  public async readOutputFile(id: string, node: string, file: string): Promise<string | undefined> {
    try {
      return await readFile(this.outputPath(id, node, file), 'utf8');
    } catch {
      return undefined;
    }
  }

  public async writeOutputFile(id: string, node: string, file: string, content: string): Promise<string> {
    const path = this.outputPath(id, node, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return path;
  }

  /** Contents of a file inside a run's folder, such as a node output by its recorded path, or undefined. */
  public async readRunFile(id: string, path: string): Promise<string | undefined> {
    return readText(this.inside(this.runDir(id), path));
  }

  /** Contents of a recorded output of a node, or undefined. */
  public async readNodeOutput(id: string, stepRun: StepRun, name: string): Promise<string | undefined> {
    const path = stepRun.outputs[name];
    if (path === undefined) {
      return undefined;
    }
    return readText(this.inside(this.nodeDir(id, stepRun.path), path));
  }

  /** Appends one entry to `transcript.jsonl`. Synchronous, so entries keep their order. */
  public appendTranscript(id: string, node: string, entry: TranscriptEntry): void {
    appendLine(join(this.nodeDir(id, node), TRANSCRIPT_FILE), JSON.stringify(entry));
  }

  /** Appends output of a command to `stdout.log` or `stderr.log`. */
  public appendLog(id: string, node: string, stream: LogStream, text: string): void {
    const file = join(this.nodeDir(id, node), `${stream}.log`);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, text);
  }

  /**
   * A node's transcript. A command node has none; its stdout and stderr logs are returned as log
   * entries instead.
   */
  public async readTranscript(id: string, node: string): Promise<TranscriptEntry[] | undefined> {
    if (!RunStore.isRunId(id)) {
      return undefined;
    }
    const dir = this.nodeDir(id, node);
    const transcript = await readText(join(dir, TRANSCRIPT_FILE));
    if (transcript !== undefined) {
      return transcript.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as TranscriptEntry);
    }
    const entries: TranscriptEntry[] = [];
    for (const stream of ['stdout', 'stderr'] as const) {
      const text = await readText(join(dir, `${stream}.log`));
      if (text !== undefined) {
        entries.push({ type: 'log', stream, text });
      }
    }
    return entries.length > 0 || await this.readStepRun(id, node) !== undefined ? entries : undefined;
  }

  /** A node's `stdout.log` or `stderr.log`, or undefined when it has none. */
  public async readLog(id: string, node: string, stream: LogStream): Promise<string | undefined> {
    if (!RunStore.isRunId(id)) {
      return undefined;
    }
    return readText(join(this.nodeDir(id, node), `${stream}.log`));
  }

  /**
   * The files in a node's `context/` folder (text inputs, the current slice), sorted by name, each
   * with the label the context resolver gave it. Other context sources are paths to existing files
   * and are not in this folder. Empty when the node wrote none.
   */
  public async readContext(id: string, node: string): Promise<ContextFile[]> {
    const files: ContextFile[] = [];
    for (const file of await this.contextFiles(id, node)) {
      files.push({ ...file, text: await readText(file.path) ?? '' });
    }
    return files;
  }

  /** Where a node's files are (see NodeFiles), without reading any of them. */
  public async nodeFiles(id: string, stepRun: StepRun): Promise<NodeFiles> {
    const dir = this.nodeDir(id, stepRun.path);
    const outputs: Record<string, string> = {};
    for (const [name, path] of Object.entries(stepRun.outputs)) {
      outputs[name] = this.inside(dir, path);
    }
    return {
      outputs,
      transcript: join(dir, TRANSCRIPT_FILE),
      logs: { stdout: join(dir, 'stdout.log'), stderr: join(dir, 'stderr.log') },
      context: await this.contextFiles(id, stepRun.path),
    };
  }

  /** The files in a node's `context/` folder, sorted by name, with their labels. */
  private async contextFiles(id: string, node: string): Promise<Omit<ContextFile, 'text'>[]> {
    if (!RunStore.isRunId(id)) {
      return [];
    }
    const dir = join(this.nodeDir(id, node), 'context');
    let names: string[];
    try {
      names = (await readdir(dir, { recursive: true, withFileTypes: true }))
        .filter(entry => entry.isFile())
        .map(entry => relative(dir, join(entry.parentPath, entry.name)))
        .sort();
    } catch {
      return [];
    }
    return names.map(name => ({ label: contextLabel(name), path: join(dir, name) }));
  }

  // ---- events --------------------------------------------------------------------------------

  /** Appends an event to `events.jsonl`. */
  public appendEvent(id: string, event: EngineEvent): void {
    appendLine(join(this.runDir(id), EVENTS_FILE), JSON.stringify(event));
  }

  /**
   * When the run last wrote anything (`events.jsonl`, else `run.json`) and the sequence number of
   * its last journaled event (0 when it has none), so a writer can continue the journal.
   */
  public async lastActivity(id: string): Promise<{ readonly at: Date; readonly seq: number } | undefined> {
    const dir = this.runDir(id);
    const events = await readText(join(dir, EVENTS_FILE));
    let seq = 0;
    for (const line of (events ?? '').trimEnd().split('\n').reverse()) {
      try {
        const event = JSON.parse(line) as { readonly seq?: unknown };
        if (typeof event.seq === 'number') {
          seq = event.seq;
          break;
        }
      } catch {
        continue;
      }
    }
    const times: number[] = [];
    for (const file of [EVENTS_FILE, RUN_FILE]) {
      try {
        times.push((await stat(join(dir, file))).mtimeMs);
      } catch {
        continue;
      }
    }
    return times.length === 0 ? undefined : { at: new Date(Math.max(...times)), seq };
  }

  /** Appends a line to the plain `run.log`. */
  public appendRunLog(id: string, line: string): void {
    appendLine(join(this.runDir(id), 'run.log'), line);
  }

  // ---- helpers -------------------------------------------------------------------------------

  private nodeDir(id: string, node: string): string {
    const parsed = stepPathCodec.parseStorage(node);
    if (!parsed.ok) {
      throw new Error(parsed.errors.map(e => e.message).join('; '));
    }
    return join(this.runDir(id), STEPS_DIR, ...node.split('/'));
  }

  /** `file` resolved inside `dir`; refuses paths that escape it. */
  private inside(dir: string, file: string): string {
    const path = resolve(dir, file);
    const rel = relative(dir, path);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`\`${file}\` is not a path inside ${dir}`);
    }
    return path;
  }
}

/** The label of a file the context resolver writes: `input-<name>.txt` is input <name>, `slice.json` the current slice. */
function contextLabel(name: string): string {
  const input = /^input-(.+)\.txt$/.exec(name);
  if (input?.[1] !== undefined) {
    return `input ${input[1]}`;
  }
  return name === 'slice.json' ? 'current slice' : name;
}

/**
 * An older run as v4 reads it. v1: a rerun is a reforge, and there is no extra context. v2 and v3
 * (v3 only added the pause fields): every entry is run-wide, and the texts of one run, which shared
 * its `note.md`, read as one text.
 */
function upgrade(run: Run): Run {
  if (run.formatVersion === RUN_FORMAT_VERSION) {
    return run;
  }
  if (run.formatVersion === 1) {
    return { ...run, ...run.parent !== undefined ? { mode: 'reforge' } : {}, extraContext: [] };
  }
  const entries: ExtraContextEntry[] = [];
  for (const entry of run.extraContext) {
    const { target: _none, ...untargeted } = entry;
    const shared = entries.findIndex(e => e.kind === 'text' && entry.kind === 'text' && e.path === entry.path);
    const earlier = entries[shared];
    if (earlier?.kind === 'text' && entry.kind === 'text') {
      entries[shared] = { ...earlier, note: `${earlier.note}${NOTE_SEPARATOR}${entry.note}` };
    } else {
      entries.push(untargeted);
    }
  }
  return { ...run, extraContext: entries };
}

async function copyInto(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, file);
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

async function readJson<T>(file: string): Promise<T | undefined> {
  const text = await readText(file);
  return text === undefined ? undefined : JSON.parse(text) as T;
}

function appendLine(file: string, line: string): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${line}\n`);
}
