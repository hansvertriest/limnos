import { mkdir, mkdtemp, readdir, readFile, rm, utimes } from 'node:fs/promises';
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

describe('CommandStepExecutor warnings', () => {
  it('removes limnos-warnings-* folders in the temp folder older than a day when a command starts', async () => {
    const temp = join(dir, 'temp');
    const now = Date.parse('2026-12-29T12:00:00Z');
    await mkdir(join(temp, 'limnos-warnings-old'), { recursive: true });
    await mkdir(join(temp, 'limnos-warnings-fresh'));
    await mkdir(join(temp, 'someone-elses-old'));
    const twoDaysAgo = new Date(now - 2 * 24 * 60 * 60 * 1000);
    const anHourAgo = new Date(now - 60 * 60 * 1000);
    await utimes(join(temp, 'limnos-warnings-old'), twoDaysAgo, twoDaysAgo);
    await utimes(join(temp, 'someone-elses-old'), twoDaysAgo, twoDaysAgo);
    await utimes(join(temp, 'limnos-warnings-fresh'), anHourAgo, anHourAgo);

    const result = await new CommandStepExecutor(process.env, 300, { tempDir: () => temp, now: () => now })
      .execute(invocation('ls "$(dirname "$LIMNOS_WARNINGS")/.." > seen.txt'), sink);

    expect(result.ok).toBe(true);
    expect(await readdir(temp)).toEqual(['limnos-warnings-fresh', 'someone-elses-old']);
    // The execution's own warnings folder was in the injected temp folder, and is gone after it.
    expect((await readFile(join(dir, 'seen.txt'), 'utf8')).split('\n').filter(name => name.startsWith('limnos-warnings-'))).toHaveLength(2);
  });

  it('runs the step when the temp folder can\'t be swept', async () => {
    const result = await new CommandStepExecutor(process.env, 300, { tempDir: () => join(dir, 'missing'), now: Date.now })
      .execute(invocation('echo ran'), sink);
    expect(result.ok).toBe(true);
  });

  function collecting(warnings: string[], onLog?: (text: string) => void): ExecutionSink {
    return {
      log: (_stream, text) => onLog?.(text),
      message: () => undefined,
      warning: raw => {
        warnings.push(raw);
        return Promise.resolve({ kept: true as const, message: raw });
      },
    };
  }

  it('passes each non-empty line of $LIMNOS_WARNINGS to the sink after a success, then removes the file', async () => {
    const warnings: string[] = [];
    const result = await new CommandStepExecutor().execute(
      invocation('echo "too many open questions" >> "$LIMNOS_WARNINGS"; echo >> "$LIMNOS_WARNINGS"; echo "  slow  " >> "$LIMNOS_WARNINGS"; echo "$LIMNOS_WARNINGS" > where.txt'),
      collecting(warnings),
    );
    expect(result.ok).toBe(true);
    // Raw lines: step-warnings trims and decides what is kept.
    expect(warnings).toEqual(['too many open questions', '  slow  ']);
    const file = (await readFile(join(dir, 'where.txt'), 'utf8')).trim();
    expect(file.startsWith(dir)).toBe(false);
    await expect(readFile(file, 'utf8')).rejects.toThrow();
  });

  it('reads the warnings of a failed command, and never fails one for its warnings file (r19)', async () => {
    const warnings: string[] = [];
    const failed = await new CommandStepExecutor().execute(invocation('echo broken >> "$LIMNOS_WARNINGS"; exit 3'), collecting(warnings));
    expect(failed).toMatchObject({ ok: false, exitCode: 3 });
    expect(warnings).toEqual(['broken']);
    const removed: string[] = [];
    const ok = await new CommandStepExecutor().execute(invocation('rm -f "$LIMNOS_WARNINGS"'), collecting(removed));
    expect(ok.ok).toBe(true);
    expect(removed).toEqual([]);
  });

  it('reads the warnings of a cancelled command', async () => {
    const warnings: string[] = [];
    const cancel = new AbortController();
    const result = await new CommandStepExecutor(process.env, 300).execute(
      invocation('echo "half done" >> "$LIMNOS_WARNINGS"; echo started; sleep 30 & wait'),
      collecting(warnings, text => {
        if (text.includes('started')) {
          cancel.abort();
        }
      }),
      cancel.signal,
    );
    expect(result).toMatchObject({ ok: false, error: 'cancelled' });
    expect(warnings).toEqual(['half done']);
  }, 15_000);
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
