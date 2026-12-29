/**
 * @mechanic command-step-executor
 * @responsibility Run a command step as a shell process.
 * @hides A step-executor. Hides spawning the shell in the cwd, env merge, streaming stdout/stderr to the sink (the step-runner saves them as the node's logs), exit code → result, a fresh temporary warnings file per execution (outside the run folder, its path in `$LIMNOS_WARNINGS`; after the process exits, whether it succeeded, failed or was cancelled, each non-empty line goes to `sink.warning` and the file is removed; missing or unreadable means no warnings; when an execution starts, `limnos-warnings-*` folders in the temp folder older than a day, left by a process that died before removing its own, are removed, best effort, never failing the step), and stopping the shell's process group when the run is cancelled (SIGTERM, then SIGKILL after a grace period or when the cancel is forced).
 * @interface step-invocation + sink → step-result.
 * @dependsOn step-executor, step-invocation, step-result, git-client
 * @rejected None worth keeping: inlining spawn in the runner is the naive option and breaks the Strategy.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withoutLeakyGitEnv } from '../git/git-client.js';
import { CANCELLED_ERROR, CancelRequest } from './step-executor.js';
import type { ExecutionSink, StepExecutor } from './step-executor.js';
import type { CommandInvocation, StepInvocation } from './step-invocation.js';
import type { StepResult } from './step-result.js';

/** How long a cancelled command gets between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 5000;
/** The env var that holds the path of the file a command writes its warnings to, one per line. */
export const WARNINGS_ENV = 'LIMNOS_WARNINGS';
/** How old a leftover warnings folder must be before an execution removes it. */
export const STALE_WARNINGS_MS = 24 * 60 * 60 * 1000;
const WARNINGS_PREFIX = 'limnos-warnings-';

/** Where warnings folders live and what time it is; injected by tests. */
export interface WarningsLocation {
  readonly tempDir: () => string;
  readonly now: () => number;
}

const SYSTEM_LOCATION: WarningsLocation = { tempDir: tmpdir, now: Date.now };

export class CommandStepExecutor implements StepExecutor {
  constructor(
    private readonly baseEnv: Readonly<Record<string, string | undefined>> = process.env,
    private readonly killGraceMs = KILL_GRACE_MS,
    private readonly location: WarningsLocation = SYSTEM_LOCATION,
  ) {}

  public async execute(invocation: StepInvocation, sink: ExecutionSink, signal?: AbortSignal): Promise<StepResult> {
    if (invocation.kind !== 'command') {
      return { ok: false, error: `the command executor can't run a ${invocation.kind} step`, durationMs: 0 };
    }
    if (signal?.aborted === true) {
      return { ok: false, error: CANCELLED_ERROR, durationMs: 0 };
    }
    await WarningsFile.sweepStale(this.location);
    const warnings = await WarningsFile.create(this.location.tempDir());
    try {
      return await this.spawn(invocation, sink, warnings, signal);
    } finally {
      // Read after the process exits, whatever its outcome (success, failure or cancel).
      await warnings.forward(sink);
    }
  }

  private spawn(invocation: CommandInvocation, sink: ExecutionSink, warnings: WarningsFile, signal?: AbortSignal): Promise<StepResult> {
    const started = Date.now();
    return new Promise(resolve => {
      const child = spawn(invocation.command, {
        shell: true,
        cwd: invocation.cwd,
        env: { ...withoutLeakyGitEnv(this.baseEnv), ...invocation.env, ...warnings.path !== undefined ? { [WARNINGS_ENV]: warnings.path } : {} },
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so a cancel stops the shell and everything it started.
        detached: true,
      });
      let closed = false;
      let escalation: NodeJS.Timeout | undefined;
      let stopForce: (() => void) | undefined;
      const signalGroup = (name: NodeJS.Signals): void => {
        if (closed || child.pid === undefined) {
          return;
        }
        try {
          process.kill(-child.pid, name);
        } catch {
          child.kill(name);
        }
      };
      // SIGTERM first; SIGKILL after the grace period, or at once when the cancel is forced.
      const kill = (): void => {
        signalGroup('SIGTERM');
        escalation = setTimeout(() => signalGroup('SIGKILL'), this.killGraceMs);
        const reason: unknown = signal?.reason;
        if (reason instanceof CancelRequest) {
          stopForce = reason.onForce(() => signalGroup('SIGKILL'));
        }
      };
      signal?.addEventListener('abort', kill, { once: true });
      child.on('close', () => {
        closed = true;
        clearTimeout(escalation);
        stopForce?.();
        signal?.removeEventListener('abort', kill);
      });
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => sink.log('stdout', chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => sink.log('stderr', chunk));
      child.on('error', error => {
        resolve({ ok: false, error: `could not start the command: ${error.message}`, durationMs: Date.now() - started });
      });
      child.on('close', (code, killedBy) => {
        const durationMs = Date.now() - started;
        if (signal?.aborted === true) {
          resolve({ ok: false, error: CANCELLED_ERROR, ...code !== null ? { exitCode: code } : {}, durationMs });
          return;
        }
        if (code === 0) {
          resolve({ ok: true, exitCode: 0, durationMs });
          return;
        }
        const error = code !== null ? `the command exited with code ${code}` : `the command was killed by ${killedBy ?? 'a signal'}`;
        resolve({ ok: false, error, ...code !== null ? { exitCode: code } : {}, durationMs });
      });
    });
  }
}

/**
 * One execution's warnings file: a fresh temporary file outside the run folder, at
 * `$LIMNOS_WARNINGS`. Each non-empty line goes to the sink as it is (step-warnings decides what is
 * kept); a missing or unreadable file means no warnings, never a failure (r19).
 */
class WarningsFile {
  private constructor(private readonly dir: string | undefined, public readonly path: string | undefined) {}

  public static async create(tempDir: string): Promise<WarningsFile> {
    try {
      const dir = await mkdtemp(join(tempDir, WARNINGS_PREFIX));
      const path = join(dir, 'warnings.txt');
      await writeFile(path, '');
      return new WarningsFile(dir, path);
    } catch {
      return new WarningsFile(undefined, undefined);
    }
  }

  /**
   * Removes the warnings folders older than a day: a process killed while its command ran never
   * removed its own. Best effort: any failure (an unreadable temp folder, a folder another process
   * removes first) is ignored, so it never fails the step.
   */
  public static async sweepStale({ tempDir, now }: WarningsLocation): Promise<void> {
    const root = tempDir();
    const names = await readdir(root).catch(() => [] as string[]);
    const cutoff = now() - STALE_WARNINGS_MS;
    await Promise.all(names.filter(name => name.startsWith(WARNINGS_PREFIX)).map(async name => {
      const path = join(root, name);
      const info = await stat(path).catch(() => undefined);
      if (info?.isDirectory() === true && info.mtimeMs < cutoff) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
      }
    }));
  }

  /** Hands every non-empty line to the sink, then removes the file. */
  public async forward(sink: ExecutionSink): Promise<void> {
    if (this.dir === undefined || this.path === undefined) {
      return;
    }
    try {
      const text = await readFile(this.path, 'utf8').catch(() => '');
      for (const line of text.split(/\r?\n/)) {
        if (line.trim() !== '') {
          await sink.warning(line).catch(() => undefined);
        }
      }
    } finally {
      await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
