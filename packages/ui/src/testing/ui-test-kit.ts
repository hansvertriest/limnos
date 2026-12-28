// Test helpers for the UI server: a throwaway project with a git repo, a gated stub executor
// (no real commands or Agent SDK calls) and an SSE reader. Test code only.
import { execFileSync } from 'node:child_process';
import type { Agent } from 'node:http';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineOverrides } from '@limnos/engine';

type StepExecutor = NonNullable<NonNullable<EngineOverrides['executors']>['command']>;
type Invocation = Parameters<StepExecutor['execute']>[0];
type StepResult = Awaited<ReturnType<StepExecutor['execute']>>;

export const DEMO_PIPELINE = `name: ui-demo
description: Two steps for the UI tests.
inputs:
  note: { type: text, default: hi }
  a: { type: git, base: main }
steps:
  - id: first
    kind: command
    run: echo first {{inputs.note}}
    git: { commit: none }
  - id: wait
    kind: command
    run: echo wait
    git: { commit: none }
`;

export interface TestProject {
  readonly root: string;
  remove(): Promise<void>;
}

/** A project folder with `pipelines/ui-demo.yaml`, a broken pipeline and a git repo `a`. */
export async function testProject(): Promise<TestProject> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'limnos-ui-')));
  await mkdir(join(root, 'pipelines'));
  await writeFile(join(root, 'pipelines/ui-demo.yaml'), DEMO_PIPELINE);
  await writeFile(join(root, 'pipelines/broken.yaml'), 'name: broken\nsteps:\n  - id: x\n    kind: nope\n');
  const repo = join(root, 'a');
  await mkdir(repo);
  const git = (...args: string[]) => {
    const env = { ...process.env };
    delete env['GIT_DIR'];
    delete env['GIT_WORK_TREE'];
    execFileSync('git', args, { cwd: repo, env });
  };
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  await writeFile(join(repo, 'README.md'), 'a');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'initial');
  return { root, remove: () => rm(root, { recursive: true, force: true }) };
}

/**
 * A command executor that logs the command and succeeds, except that a command containing `wait`
 * blocks while the gate is closed, until it opens or the run is cancelled.
 */
export class GatedExecutor implements StepExecutor {
  private closed = false;
  private readonly waiting = new Set<() => void>();
  public readonly commands: string[] = [];
  /** What an agent step writes into its output dir, by file name: each declared output found here. */
  public readonly files = new Map<string, string>();

  public close(): void {
    this.closed = true;
  }

  public open(): void {
    this.closed = false;
    for (const release of [...this.waiting]) {
      release();
    }
  }

  public async execute(invocation: Invocation, sink: Parameters<StepExecutor['execute']>[1], signal?: AbortSignal): Promise<StepResult> {
    const command = invocation.kind === 'command' ? invocation.command : invocation.prompt;
    this.commands.push(command);
    sink.log('stdout', `ran ${command}\n`);
    if (command.includes('wait') && this.closed) {
      await new Promise<void>(resolve => {
        const release = () => {
          this.waiting.delete(release);
          resolve();
        };
        this.waiting.add(release);
        signal?.addEventListener('abort', release, { once: true });
      });
      if (signal?.aborted === true) {
        return { ok: false, error: 'cancelled', durationMs: 1 };
      }
    }
    if (invocation.kind === 'agent') {
      for (const file of invocation.outputs) {
        const text = this.files.get(file);
        if (text !== undefined) {
          await writeFile(join(invocation.outputDir, file), text);
        }
      }
      return { ok: true, finalMessage: 'done', durationMs: 1 };
    }
    return { ok: true, exitCode: 0, durationMs: 1 };
  }
}

/** One parsed SSE frame. */
export interface SseFrame {
  readonly event: string;
  readonly id?: string;
  readonly data: unknown;
}

/** Reads an SSE response frame by frame. */
export class SseReader {
  private buffer = '';
  private readonly frames: SseFrame[] = [];
  private readonly decoder = new TextDecoder();
  private done = false;

  private constructor(private readonly reader: { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }> }, private readonly stop: () => void) {}

  public static async open(url: string, headers: Record<string, string> = {}): Promise<{ status: number; reader: SseReader }> {
    const abort = new AbortController();
    const response = await fetch(url, { headers, signal: abort.signal });
    if (response.body === null) {
      throw new Error('no body');
    }
    return { status: response.status, reader: new SseReader(response.body.getReader(), () => abort.abort()) };
  }

  /** Over node:http with the given agent, so a test can cap the sockets as a browser does. */
  public static openWith(agent: Agent, port: number, path: string): Promise<{ status: number; reader: SseReader }> {
    return new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, path, agent }, response => {
        const chunks = response[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
        const read = async (): Promise<{ done: boolean; value: Uint8Array | undefined }> => {
          const next = await chunks.next().catch(() => ({ done: true as const, value: undefined }));
          return next.done === true ? { done: true, value: undefined } : { done: false, value: next.value };
        };
        resolve({ status: response.statusCode ?? 0, reader: new SseReader({ read }, () => request.destroy()) });
      });
      request.on('error', reject);
      request.end();
    });
  }

  /** The next frame (comments skipped), or undefined when the stream ended. */
  public async next(): Promise<SseFrame | undefined> {
    while (this.frames.length === 0 && !this.done) {
      const { value, done } = await this.reader.read();
      if (done) {
        this.done = true;
        break;
      }
      this.buffer += this.decoder.decode(value, { stream: true });
      let end: number;
      while ((end = this.buffer.indexOf('\n\n')) >= 0) {
        const block = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        const fields = new Map<string, string>();
        for (const line of block.split('\n')) {
          if (line.startsWith(':') || line === '') {
            continue;
          }
          const at = line.indexOf(': ');
          fields.set(line.slice(0, at), line.slice(at + 2));
        }
        const data = fields.get('data');
        if (data !== undefined) {
          const id = fields.get('id');
          this.frames.push({ event: fields.get('event') ?? 'message', ...id !== undefined ? { id } : {}, data: JSON.parse(data) as unknown });
        }
      }
    }
    return this.frames.shift();
  }

  /** Every remaining frame until the server ends the stream. */
  public async rest(): Promise<SseFrame[]> {
    const frames: SseFrame[] = [];
    for (let frame = await this.next(); frame !== undefined; frame = await this.next()) {
      frames.push(frame);
    }
    return frames;
  }

  public close(): void {
    this.stop();
  }
}

/** Writes files into the project's repo `a` and commits them on `main`, e.g. a fixture project to review. */
export async function seedRepo(project: TestProject, files: Readonly<Record<string, string>>): Promise<void> {
  const repo = join(project.root, 'a');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(repo, path, '..'), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  execFileSync('git', ['add', '--all'], { cwd: repo, env });
  execFileSync('git', ['commit', '--quiet', '-m', 'seed'], { cwd: repo, env });
}

/** What a scripted step does to the repos: files to write (a `null` text deletes the file), per repo name. */
export type RepoEdits = Readonly<Record<string, Readonly<Record<string, string | null>>>>;

/**
 * A stub executor whose command steps edit the run's worktrees: each command maps to the edits it
 * makes, and the engine commits them like a real step's changes. Commands with no script just pass.
 * A command listed in `held` waits until `release()`, so a test can look at a running run.
 */
export class ScriptedExecutor implements StepExecutor {
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly scripts: Readonly<Record<string, RepoEdits>>,
    private readonly held: readonly string[] = [],
    /** Files a command (or agent prompt) writes into its output folder, e.g. a slicer's `slices.json`. */
    private readonly outputs: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
  ) {}

  public release(): void {
    for (const resume of this.waiting.splice(0)) {
      resume();
    }
  }

  public async execute(invocation: Invocation): Promise<StepResult> {
    const command = invocation.kind === 'command' ? invocation.command : invocation.prompt;
    for (const [repo, files] of Object.entries(this.scripts[command] ?? {})) {
      const dir = invocation.repoDirs[repo];
      if (dir === undefined) {
        continue;
      }
      for (const [path, text] of Object.entries(files)) {
        if (text === null) {
          await rm(join(dir, path), { force: true });
        } else {
          await mkdir(join(dir, path, '..'), { recursive: true });
          await writeFile(join(dir, path), text);
        }
      }
    }
    for (const [file, text] of Object.entries(this.outputs[command] ?? {})) {
      await writeFile(join(invocation.outputDir, file), text);
    }
    if (this.held.includes(command)) {
      await new Promise<void>(resolve => this.waiting.push(resolve));
    }
    return invocation.kind === 'agent' ? { ok: true, finalMessage: 'done', durationMs: 1 } : { ok: true, exitCode: 0, durationMs: 1 };
  }
}
