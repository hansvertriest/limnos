import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServerConfig, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assistant, result, scriptedSession, toolResults } from '../testing/fake-agent-session.js';
import { AgentStepExecutor, taskMessage, WARN_TOOL } from './agent-step-executor.js';
import type { QueryFunction } from './agent-step-executor.js';
import type { ExecutionSink } from './step-executor.js';
import type { AgentInvocation } from './step-invocation.js';

let dir: string;
let messages: [string, string][];
let warnings: string[];
let calls: { prompt: string; options: Options }[];
const sink: ExecutionSink = {
  log: () => undefined,
  message: (role, text) => messages.push([role, text]),
  warning: raw => {
    warnings.push(raw);
    return Promise.resolve(raw === 'again' ? { kept: false as const, reason: 'this warning was already recorded' } : { kept: true as const, message: raw });
  },
};

/** A fake `query()` that records its call and yields the scripted messages. */
function fakeQuery(script: () => AsyncIterable<SDKMessage>): QueryFunction {
  return params => {
    calls.push(params);
    return script();
  };
}

function invocation(extra: Partial<AgentInvocation> = {}): AgentInvocation {
  return {
    kind: 'agent',
    prompt: 'Write hello.txt in repo a.',
    permissionMode: 'acceptEdits',
    cwd: join(dir, 'workspace'),
    env: { STEP: 'yes' },
    outputDir: join(dir, 'out'),
    repoDirs: { a: join(dir, 'workspace/a') },
    context: [{ label: 'input scope', path: join(dir, 'inputs/scope.md'), origin: 'declared' }],
    outputs: ['plan.md'],
    ...extra,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-agent-'));
  messages = [];
  warnings = [];
  calls = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('AgentStepExecutor options', () => {
  it('builds one isolated session from the invocation', async () => {
    const instructions = join(dir, 'scope.md');
    await writeFile(instructions, 'You are the scoper.');
    const executor = new AgentStepExecutor(fakeQuery(() => scriptedSession('done')), { PATH: '/bin', STEP: 'base', GIT_DIR: '/elsewhere/.git', GIT_WORK_TREE: '/elsewhere' });
    await executor.execute(invocation({ instructionsPath: instructions, model: 'claude-haiku-4-5', tools: ['Read', 'Write'], maxTurns: 5 }), sink);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toEqual({
      cwd: join(dir, 'workspace'),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: 'You are the scoper.' },
      settingSources: [],
      permissionMode: 'acceptEdits',
      permissionPrompts: 'none',
      tools: ['Read', 'Write'],
      // The warn tool is always allowed, beside the allowlist (r22).
      allowedTools: ['Read', 'Write', 'mcp__limnos__warn'],
      mcpServers: { limnos: expect.objectContaining({ type: 'sdk', name: 'limnos' }) as unknown },
      model: 'claude-haiku-4-5',
      maxTurns: 5,
      env: { PATH: '/bin', STEP: 'yes', CLAUDE_AGENT_SDK_CLIENT_APP: 'limnos/0.0.0' },
      abortController: expect.any(AbortController) as AbortController,
    });
  });

  it('leaves out what the YAML leaves out, and opts in to bypassPermissions only when asked', async () => {
    const executor = new AgentStepExecutor(fakeQuery(() => scriptedSession('done')), {});
    await executor.execute(invocation({ permissionMode: 'bypassPermissions' }), sink);
    const options = calls[0]?.options ?? {};
    expect(options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' });
    expect(options).not.toHaveProperty('tools');
    expect(options).not.toHaveProperty('model');
    expect(options).not.toHaveProperty('maxTurns');
    expect(options).toMatchObject({ permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true });
    expect(options.allowedTools).toEqual(['mcp__limnos__warn']);
  });

  it('fails without starting a session when the instructions file is missing', async () => {
    const executor = new AgentStepExecutor(fakeQuery(() => scriptedSession('done')), {});
    const outcome = await executor.execute(invocation({ instructionsPath: join(dir, 'missing.md') }), sink);
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/^could not read the instructions/);
    expect(calls).toHaveLength(0);
  });
});

describe('taskMessage', () => {
  it('lists context, repos and the output dir as paths, never contents', async () => {
    await writeFile(join(dir, 'secret.md'), 'CONTENT-THAT-MUST-NOT-APPEAR');
    const text = taskMessage(invocation({ context: [{ label: 'file context/secret.md', path: join(dir, 'secret.md'), origin: 'declared' }] }));
    expect(text).toBe([
      'Write hello.txt in repo a.',
      '',
      '## Context',
      'Read these files yourself as you need them:',
      `- file context/secret.md: ${join(dir, 'secret.md')}`,
      '',
      '## Repos',
      'Each repo is a git worktree; edit the code there:',
      `- a: ${join(dir, 'workspace/a')}`,
      '',
      '## Output',
      `Write exactly these files into the output dir ${join(dir, 'out')}:`,
      '- plan.md',
      'Only the declared outputs go in the output dir. Code changes belong in the repos above: never copy',
      'code or other files into the output dir. Your final message is saved as the step\'s summary.',
    ].join('\n'));
    expect(text).not.toContain('CONTENT-THAT-MUST-NOT-APPEAR');
  });

  it('opens a patched node with the patch preamble, and a conflict section before it', () => {
    const patch = { previousRun: 'r0', previousOutputs: ['plan'], conflicts: [] };
    const context: AgentInvocation['context'] = [
      { label: 'Context for repo a: AGENTS.md', path: join(dir, 'AGENTS.md'), origin: 'repo-context' },
      { label: 'input scope', path: join(dir, 'inputs/scope.md'), origin: 'declared' },
      { label: 'Your previous output plan', path: join(dir, 'out/plan.md'), origin: 'previous-output' },
      { label: 'Extra context (run r1, run-wide)', path: join(dir, 'note-1.md'), origin: 'extra-context' },
      { label: 'Extra context (run r1, for this node): spec.md', path: join(dir, 'spec.md'), origin: 'extra-context' },
    ];
    const plain = taskMessage(invocation({ patch, context }));
    expect(plain.startsWith([
      '## Patch',
      'You already ran this step in run r0. Its result is in the code on this branch and in your previous outputs, listed under Context below and already in your output dir. The user added this context for the patch, listed under Context below: Extra context (run r1, run-wide); Extra context (run r1, for this node): spec.md. Change the existing work to take it into account instead of starting over; the rest of the context is what this step is always given.',
      '',
      'Write hello.txt in repo a.',
    ].join('\n'))).toBe(true);
    // Repo conventions and declared context are never presented as the user's patch notes.
    const preamble = plain.slice(0, plain.indexOf('Write hello.txt'));
    expect(preamble).not.toContain('Context for repo');
    expect(preamble).not.toContain('input scope');
    // A patched node that got none of the extra context is not told the user added some.
    expect(taskMessage(invocation({ patch, context: context.slice(0, 3) }))).toContain('listed under Context below and already in your output dir. Change the existing work instead of starting over.');
    const conflicted = taskMessage(invocation({ patch: { ...patch, conflicts: [{ repo: 'a', files: ['x.ts', 'y.ts'], commits: ['c1'] }] } }));
    expect(conflicted.startsWith([
      '## Replay conflict',
      'Replaying your previous commits onto the new base conflicted in a: x.ts, y.ts. Resolve these conflicts first, keeping the intent of both sides, then apply the context. A conflicted file without markers (binary, or deleted on one side) stays unresolved until you change it, or run `git add` or `git rm` on it to keep it as it is. Don\'t commit or run git cherry-pick/merge yourself: limnos commits your work.',
      '',
      '## Patch',
    ].join('\n'))).toBe(true);
    expect(taskMessage(invocation())).not.toContain('## Patch');
  });

  it('tells a step without declared outputs to leave the output dir empty', () => {
    const text = taskMessage(invocation({ outputs: [] }));
    expect(text).toContain(`This step declares no output files: leave the output dir ${join(dir, 'out')} empty.`);
    expect(text).toContain('Code changes belong in the repos above');
  });

  it('skips empty sections', () => {
    expect(taskMessage(invocation({ context: [], repoDirs: {} }))).not.toMatch(/## (Context|Repos)/);
  });
});

describe('AgentStepExecutor results', () => {
  it('streams agent text and tool activity, and maps the result to summary, cost, tokens and turns', async () => {
    const script = async function* (): AsyncGenerator<SDKMessage> {
      await Promise.resolve();
      yield assistant({ type: 'text', text: 'Looking around.' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } });
      yield toolResults({ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'permission denied' }, { type: 'tool_result', tool_use_id: 't2', content: 'ok' });
      yield assistant({ type: 'thinking', thinking: 'hidden' }, { type: 'tool_use', name: 'Edit', input: { old: 'x' } });
      yield result('Wrote hello.txt.', { costUsd: 0.0123, turns: 4 });
    };
    const outcome = await new AgentStepExecutor(fakeQuery(script), {}).execute(invocation(), sink);
    expect(messages).toEqual([
      ['assistant', 'Looking around.'],
      ['tool', 'Bash ls -la'],
      ['tool', 'tool error: permission denied'],
      ['tool', 'Edit {"old":"x"}'],
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      finalMessage: 'Wrote hello.txt.',
      costUsd: 0.0123,
      turns: 4,
      tokens: { input: 101, output: 52, cacheRead: 7, cacheWrite: 3 },
    });
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('fails on hitting maxTurns, keeping the cost', async () => {
    const outcome = await new AgentStepExecutor(fakeQuery(() => scriptedSession('', { subtype: 'error_max_turns', turns: 5, costUsd: 0.5 })), {})
      .execute(invocation({ maxTurns: 5 }), sink);
    expect(outcome).toMatchObject({ ok: false, error: 'the agent hit maxTurns (5) before it finished', costUsd: 0.5, turns: 5 });
  });

  it('fails on an execution error and on a success result flagged as an error', async () => {
    const failed = await new AgentStepExecutor(fakeQuery(() => scriptedSession('', { subtype: 'error_during_execution', errors: ['boom'] })), {})
      .execute(invocation(), sink);
    expect(failed).toMatchObject({ ok: false, error: 'the agent session failed (error_during_execution): boom' });
    const apiError = await new AgentStepExecutor(fakeQuery(() => scriptedSession('API Error: 401', { isError: true })), {})
      .execute(invocation(), sink);
    expect(apiError).toMatchObject({ ok: false, error: 'the agent session ended with an error: API Error: 401' });
  });

  it('fails when the session throws or ends without a result', async () => {
    const throwing = async function* (): AsyncGenerator<SDKMessage> {
      await Promise.resolve();
      yield assistant({ type: 'text', text: 'hi' });
      throw new Error('process exited with code 1');
    };
    expect(await new AgentStepExecutor(fakeQuery(throwing), {}).execute(invocation(), sink))
      .toMatchObject({ ok: false, error: 'the agent session failed: process exited with code 1' });
    const silent = async function* (): AsyncGenerator<SDKMessage> {
      await Promise.resolve();
      yield assistant({ type: 'text', text: 'hi' });
    };
    expect(await new AgentStepExecutor(fakeQuery(silent), {}).execute(invocation(), sink))
      .toMatchObject({ ok: false, error: 'the agent session ended without a result' });
  });

  it('refuses a command invocation', async () => {
    const command = { kind: 'command', command: 'ls', cwd: dir, env: {}, outputDir: dir, repoDirs: {}, context: [] } as const;
    expect((await new AgentStepExecutor(fakeQuery(() => scriptedSession('x')), {}).execute(command, sink)).ok).toBe(false);
  });
});

describe('AgentStepExecutor cancel', () => {
  it('aborts the session when the signal aborts and fails the step as cancelled', async () => {
    const cancel = new AbortController();
    const query: QueryFunction = params => {
      calls.push(params);
      return (async function* (): AsyncGenerator<SDKMessage> {
        yield assistant({ type: 'text', text: 'Working.' });
        cancel.abort();
        // The SDK ends the session with an error once its abort controller fires.
        await Promise.resolve();
        if (params.options.abortController?.signal.aborted === true) {
          throw new Error('Operation aborted');
        }
        yield* scriptedSession('done');
      })();
    };
    const outcome = await new AgentStepExecutor(query, {}).execute(invocation(), sink, cancel.signal);
    expect(outcome).toMatchObject({ ok: false, error: 'cancelled' });
    expect(calls[0]?.options.abortController?.signal.aborted).toBe(true);
  });

  it('does not start a session when the run was already cancelled', async () => {
    const cancel = new AbortController();
    cancel.abort();
    const outcome = await new AgentStepExecutor(fakeQuery(() => scriptedSession('done')), {}).execute(invocation(), sink, cancel.signal);
    expect(outcome).toMatchObject({ ok: false, error: 'cancelled' });
    expect(calls).toHaveLength(0);
  });
});

/** Calls a tool of a session's in-process MCP server, the way the SDK does when the agent uses it. */
async function callTool(options: Options, server: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  const config = options.mcpServers?.[server] as (McpServerConfig & { instance?: { _registeredTools?: Record<string, { handler: (a: unknown, extra: unknown) => Promise<unknown> }> } }) | undefined;
  const registered = config?.instance?._registeredTools?.[name];
  if (registered === undefined) {
    throw new Error(`no tool ${server}/${name}`);
  }
  return registered.handler(args, {});
}

describe('AgentStepExecutor warn tool', () => {
  it('gives every session the warn tool, passing the raw text to the sink and answering what became of it', async () => {
    const answers: unknown[] = [];
    const executor = new AgentStepExecutor(params => {
      calls.push(params);
      return (async function* () {
        answers.push(await callTool(params.options, 'limnos', 'warn', { message: 'too many open questions' }));
        answers.push(await callTool(params.options, 'limnos', 'warn', { message: 'again' }));
        yield* scriptedSession('done');
      })();
    }, {});
    // A narrow allowlist and the strictest mode still leave the warn tool allowed (r22).
    const outcome = await executor.execute(invocation({ tools: ['Read'], permissionMode: 'default' }), sink);
    expect(outcome.ok).toBe(true);
    expect(warnings).toEqual(['too many open questions', 'again']);
    expect(answers).toEqual([
      { content: [{ type: 'text', text: 'recorded' }] },
      { content: [{ type: 'text', text: 'not recorded: this warning was already recorded' }] },
    ]);
    expect(calls[0]?.options.tools).toEqual(['Read']);
    expect(calls[0]?.options.allowedTools).toContain(WARN_TOOL);
    // No wording about warnings in the prompt: the tool description is it.
    expect(calls[0]?.prompt).not.toMatch(/warn/i);
  });

  it('answers instead of erroring when recording the warning fails (r19)', async () => {
    let answer: unknown;
    const failing = { ...sink, warning: () => Promise.reject(new Error('disk full')) };
    const executor = new AgentStepExecutor(params => (async function* () {
      answer = await callTool(params.options, 'limnos', 'warn', { message: 'x' });
      yield* scriptedSession('done');
    })(), {});
    expect((await executor.execute(invocation(), failing)).ok).toBe(true);
    expect(answer).toEqual({ content: [{ type: 'text', text: 'not recorded: disk full' }] });
  });
});
