import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandStepExecutor } from './command-step-executor.js';
import type { ExecutionSink } from './step-executor.js';
import { CancelRequest, ExecutorRegistry } from './step-executor.js';
import type { CommandInvocation } from './step-invocation.js';

let dir: string;
let logs: [string, string][];
const sink: ExecutionSink = {
  log: (stream, text) => logs.push([stream, text]),
  message: () => undefined,
  warning: raw => Promise.resolve({ kept: true as const, message: raw }),
};

function invocation(command: string, env: Record<string, string> = {}): CommandInvocation {
  return { kind: 'command', command, cwd: dir, env, outputDir: dir, repoDirs: {}, context: [] };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-cmd-'));
  logs = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('CommandStepExecutor', () => {
  it('runs the shell command in the cwd with the merged env and streams output', async () => {
    const result = await new CommandStepExecutor({ PATH: process.env['PATH'], BASE: 'base' })
      .execute(invocation('echo "$BASE $EXTRA" > out.txt && echo done && echo warn >&2', { EXTRA: 'extra' }), sink);
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(await readFile(join(dir, 'out.txt'), 'utf8')).toBe('base extra\n');
    expect(logs).toContainEqual(['stdout', 'done\n']);
    expect(logs).toContainEqual(['stderr', 'warn\n']);
  });

  it('drops GIT_DIR and the other GIT_* variables that point git elsewhere from the base env', async () => {
    const result = await new CommandStepExecutor({ PATH: process.env['PATH'], GIT_DIR: '/elsewhere/.git', GIT_WORK_TREE: '/elsewhere', GIT_INDEX_FILE: '/elsewhere/index', GIT_AUTHOR_NAME: 'kept' })
      .execute(invocation('echo "[$GIT_DIR][$GIT_WORK_TREE][$GIT_INDEX_FILE][$GIT_AUTHOR_NAME]" > env.txt'), sink);
    expect(result.ok).toBe(true);
    expect(await readFile(join(dir, 'env.txt'), 'utf8')).toBe('[][][][kept]\n');
  });

  it('fails with the exit code of a failing command', async () => {
    const result = await new CommandStepExecutor().execute(invocation('exit 3'), sink);
    expect(result).toMatchObject({ ok: false, exitCode: 3, error: 'the command exited with code 3' });
  });

  it('kills the command and everything it started when the signal aborts', async () => {
    const cancel = new AbortController();
    // A short grace period, so a slow SIGTERM under full-suite load still ends in a SIGKILL well within the timeout.
    const running = new CommandStepExecutor(process.env, 300).execute(invocation('echo started; sleep 30 & wait; echo never > after.txt'), {
      log: (stream, text) => {
        logs.push([stream, text]);
        if (text.includes('started')) {
          cancel.abort();
        }
      },
      message: () => undefined,
      warning: raw => Promise.resolve({ kept: true as const, message: raw }),
    }, cancel.signal);
    const result = await running;
    expect(result).toMatchObject({ ok: false, error: 'cancelled' });
    expect(result.durationMs).toBeLessThan(10_000);
    await expect(readFile(join(dir, 'after.txt'), 'utf8')).rejects.toThrow();
  }, 15_000);

  it('kills a command that ignores SIGTERM after the grace period', async () => {
    const cancel = new AbortController();
    const running = new CommandStepExecutor(process.env, 300).execute(invocation('trap "" TERM; echo started; sleep 60; echo never > after.txt'), {
      log: (_stream, text) => {
        if (text.includes('started')) {
          cancel.abort(new CancelRequest());
        }
      },
      message: () => undefined,
      warning: raw => Promise.resolve({ kept: true as const, message: raw }),
    }, cancel.signal);
    const result = await running;
    expect(result).toMatchObject({ ok: false, error: 'cancelled' });
    expect(result.durationMs).toBeLessThan(4000);
    await expect(readFile(join(dir, 'after.txt'), 'utf8')).rejects.toThrow();
  });

  it('kills it at once when the cancel is forced', async () => {
    const cancel = new AbortController();
    const request = new CancelRequest();
    const running = new CommandStepExecutor(process.env, 60_000).execute(invocation('trap "" TERM; echo started; sleep 60'), {
      log: (_stream, text) => {
        if (text.includes('started')) {
          cancel.abort(request);
          setTimeout(() => request.force(), 100);
        }
      },
      message: () => undefined,
      warning: raw => Promise.resolve({ kept: true as const, message: raw }),
    }, cancel.signal);
    const result = await running;
    expect(result).toMatchObject({ ok: false, error: 'cancelled' });
    expect(result.durationMs).toBeLessThan(4000);
  });

  it('does not start a command when the run was already cancelled', async () => {
    const cancel = new AbortController();
    cancel.abort();
    expect(await new CommandStepExecutor().execute(invocation('echo x > x.txt'), sink, cancel.signal)).toMatchObject({ ok: false, error: 'cancelled' });
    await expect(readFile(join(dir, 'x.txt'), 'utf8')).rejects.toThrow();
  });

  it('refuses an agent invocation', async () => {
    const agent = { ...invocation('x'), kind: 'agent', prompt: 'p', permissionMode: 'acceptEdits', outputs: [] } as const;
    expect((await new CommandStepExecutor().execute(agent, sink)).ok).toBe(false);
  });
});

describe('ExecutorRegistry', () => {
  it('finds a registered executor and explains a missing one', () => {
    const registry = new ExecutorRegistry({ command: new CommandStepExecutor() });
    expect(registry.executorFor('command').ok).toBe(true);
    const agent = registry.executorFor('agent');
    expect(agent.ok).toBe(false);
    expect(!agent.ok && agent.error).toMatch(/^agent executor not available/);
  });
});
