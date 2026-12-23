/**
 * @mechanic command-step-executor
 * @responsibility Run a command step as a shell process.
 * @hides A step-executor. Hides spawning the shell in the cwd, env merge, streaming stdout/stderr to the sink (the step-runner saves them as the node's logs), exit code → result, and stopping the shell's process group when the run is cancelled (SIGTERM, then SIGKILL after a grace period or when the cancel is forced).
 * @interface step-invocation + sink → step-result.
 * @dependsOn step-executor, step-invocation, step-result, git-client
 * @rejected None worth keeping: inlining spawn in the runner is the naive option and breaks the Strategy.
 */
import { spawn } from 'node:child_process';
import { withoutLeakyGitEnv } from '../git/git-client.js';
import { CANCELLED_ERROR, CancelRequest } from './step-executor.js';
import type { ExecutionSink, StepExecutor } from './step-executor.js';
import type { StepInvocation } from './step-invocation.js';
import type { StepResult } from './step-result.js';

/** How long a cancelled command gets between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 5000;

export class CommandStepExecutor implements StepExecutor {
  constructor(
    private readonly baseEnv: Readonly<Record<string, string | undefined>> = process.env,
    private readonly killGraceMs = KILL_GRACE_MS,
  ) {}

  public execute(invocation: StepInvocation, sink: ExecutionSink, signal?: AbortSignal): Promise<StepResult> {
    if (invocation.kind !== 'command') {
      return Promise.resolve({ ok: false, error: `the command executor can't run a ${invocation.kind} step`, durationMs: 0 });
    }
    if (signal?.aborted === true) {
      return Promise.resolve({ ok: false, error: CANCELLED_ERROR, durationMs: 0 });
    }
    const started = Date.now();
    return new Promise(resolve => {
      const child = spawn(invocation.command, {
        shell: true,
        cwd: invocation.cwd,
        env: { ...withoutLeakyGitEnv(this.baseEnv), ...invocation.env },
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
