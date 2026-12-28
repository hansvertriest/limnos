import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { SdkBuddyAgent } from './buddy-agent.js';
import type { BuddyQuery, BuddyToolset, BuddyTurn } from './buddy-agent.js';

const tools: BuddyToolset = {
  proposeFix: () => Promise.resolve('p1'),
  logFix: () => Promise.resolve('ok'),
  finishReview: () => Promise.resolve('ok'),
  showDiff: () => Promise.resolve('diff'),
  stepTranscript: () => Promise.resolve('transcript'),
};

const turn: BuddyTurn = { systemPrompt: 'SYSTEM', prompt: 'PROMPT', cwd: '/co', recap: 'RECAP', tools };

const delta = (text: string): SDKMessage => ({ type: 'stream_event', session_id: 's9', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } }) as unknown as SDKMessage;
const toolCall = (name: string): SDKMessage => ({ type: 'assistant', session_id: 's9', message: { content: [{ type: 'text', text: 'ignored' }, { type: 'tool_use', name, input: {} }] } }) as unknown as SDKMessage;
const success: SDKMessage = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's9' } as unknown as SDKMessage;

function recordingQuery(...sessions: (() => AsyncGenerator<SDKMessage>)[]): { query: BuddyQuery; calls: { prompt: string; options: Options }[] } {
  const calls: { prompt: string; options: Options }[] = [];
  return {
    calls,
    query: params => {
      calls.push(params);
      const next = sessions.shift();
      if (next === undefined) {
        throw new Error('no more sessions');
      }
      return next();
    },
  };
}

function sink(): { texts: string[]; tools: string[]; text: (t: string) => void; toolUse: (n: string) => void } {
  const texts: string[] = [];
  const used: string[] = [];
  return { texts, tools: used, text: t => texts.push(t), toolUse: n => used.push(n) };
}

describe('SdkBuddyAgent', () => {
  it('streams text deltas and tool calls, with read-only tools and the fix server', async () => {
    const { query, calls } = recordingQuery(async function* () {
      await Promise.resolve();
      yield delta('Hel');
      yield delta('lo');
      yield toolCall('mcp__review__propose_fix');
      yield toolCall('Read');
      yield success;
    });
    const out = sink();
    const result = await new SdkBuddyAgent({ model: 'claude-x' }, query, { PATH: '/bin', GIT_DIR: '/leak' }).run(turn, out, new AbortController().signal);
    expect(result).toEqual({ ok: true, sessionId: 's9' });
    expect(out.texts).toEqual(['Hel', 'lo']);
    expect(out.tools).toEqual(['propose_fix', 'Read']);
    const options = calls[0]?.options;
    expect(calls[0]?.prompt).toBe('PROMPT');
    expect(options).toMatchObject({
      cwd: '/co', systemPrompt: 'SYSTEM', settingSources: [], permissionPrompts: 'none', tools: ['Read', 'Grep', 'Glob'], includePartialMessages: true, model: 'claude-x',
    });
    expect(options?.allowedTools).toEqual(['mcp__review__propose_fix', 'mcp__review__propose_pipeline_fix', 'mcp__review__log_fix', 'mcp__review__finish_review', 'mcp__review__show_diff', 'mcp__review__step_transcript']);
    expect(Object.keys(options?.mcpServers ?? {})).toEqual(['review']);
    expect(options?.hooks?.PreToolUse?.[0]).toMatchObject({ matcher: 'Read|Grep|Glob', onFailure: 'block' });
    expect(options?.env?.['GIT_DIR']).toBeUndefined();
    expect(options?.resume).toBeUndefined();
  });

  it('resumes the session, and starts fresh with the recap when it cannot be resumed', async () => {
    const { query, calls } = recordingQuery(
      async function* () {
        await Promise.resolve();
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['no such session'] } as unknown as SDKMessage;
      },
      async function* () {
        await Promise.resolve();
        yield delta('Back.');
        yield success;
      },
    );
    const result = await new SdkBuddyAgent({}, query).run({ ...turn, sessionId: 'old' }, sink(), new AbortController().signal);
    expect(result).toEqual({ ok: true, sessionId: 's9' });
    expect(calls.map(c => c.options.resume)).toEqual(['old', undefined]);
    expect(calls[1]?.prompt).toBe('RECAP\n\nPROMPT');
  });

  it('reports a failed session after output as an error, not a retry', async () => {
    const { query, calls } = recordingQuery(async function* () {
      await Promise.resolve();
      yield delta('Part');
      throw new Error('boom');
    });
    const result = await new SdkBuddyAgent({}, query).run({ ...turn, sessionId: 'old' }, sink(), new AbortController().signal);
    expect(result).toEqual({ ok: false, error: 'the buddy session failed: boom', sessionId: 's9' });
    expect(calls).toHaveLength(1);
  });

  it('stops when aborted', async () => {
    const abort = new AbortController();
    const { query } = recordingQuery(async function* () {
      await Promise.resolve();
      yield delta('a');
      abort.abort();
      yield delta('b');
    });
    const out = sink();
    expect(await new SdkBuddyAgent({}, query).run(turn, out, abort.signal)).toEqual({ ok: false, error: 'stopped', sessionId: 's9' });
    expect(out.texts).toEqual(['a']);
  });
});
