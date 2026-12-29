import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { SpeechError } from './speech-services.js';
import { MAX_RUNDOWN_SPOKEN_CHARS, RUNDOWN_SYSTEM_PROMPT, rundownPrompt, SdkSpokenRundown } from './spoken-rundown.js';
import type { RundownQuery } from './spoken-rundown.js';

const delta = (text: string): SDKMessage => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } }) as unknown as SDKMessage;
const failed = (): SDKMessage => ({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['not logged in'] }) as unknown as SDKMessage;

/** A scripted query(): yields `messages`, waiting `delayMs` before each; records the options it got. */
function scripted(messages: readonly SDKMessage[], delayMs = 0): { query: RundownQuery; calls: { prompt: string; options: Options }[] } {
  const calls: { prompt: string; options: Options }[] = [];
  const query: RundownQuery = params => {
    calls.push(params);
    return (async function* () {
      for (const message of messages) {
        if (delayMs > 0) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, delayMs);
            params.options.abortController?.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            });
          });
        }
        yield message;
      }
    })();
  };
  return { query, calls };
}

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let text = '';
  for await (const chunk of stream) {
    text += chunk;
  }
  return text;
}

describe('SdkSpokenRundown', () => {
  it('streams the text a small model writes, with no tools and one turn', async () => {
    const { query, calls } = scripted([delta('I found one problem. '), delta('Want me to dig in?')]);
    const rundown = new SdkSpokenRundown({ query, env: {} });
    expect(await collect(rundown.rundown({ reply: '- a\n- b', asked: 'Safe?' }, new AbortController().signal))).toBe('I found one problem. Want me to dig in?');
    const options = calls[0]?.options;
    expect(options).toMatchObject({ model: 'haiku', tools: [], allowedTools: [], maxTurns: 1, settingSources: [], includePartialMessages: true, persistSession: false, systemPrompt: RUNDOWN_SYSTEM_PROMPT });
    expect(calls[0]?.prompt).toContain('<asked>\nSafe?\n</asked>');
    expect(calls[0]?.prompt).toContain('<reply>\n- a\n- b\n</reply>');
  });

  it('uses the configured model', async () => {
    const { query, calls } = scripted([delta('Fine.')]);
    await collect(new SdkSpokenRundown({ query, model: 'claude-haiku-4-5', env: {} }).rundown({ reply: 'x' }, new AbortController().signal));
    expect(calls[0]?.options.model).toBe('claude-haiku-4-5');
  });

  it('fails on a model error, then rests so the voice reads literally without waiting', async () => {
    let now = 0;
    const { query } = scripted([failed()]);
    const rundown = new SdkSpokenRundown({ query, env: {}, now: () => now, restMs: 1000 });
    await expect(collect(rundown.rundown({ reply: 'x' }, new AbortController().signal))).rejects.toThrow(SpeechError);
    expect(await rundown.available()).toBe(false);
    now = 1000;
    expect(await rundown.available()).toBe(true);
  });

  it('fails when no text comes within the first-text timeout', async () => {
    const { query } = scripted([delta('Too late.')], 200);
    const rundown = new SdkSpokenRundown({ query, env: {}, firstTextMs: 20 });
    await expect(collect(rundown.rundown({ reply: 'x' }, new AbortController().signal))).rejects.toThrow(/in time|failed/);
  });

  it('fails when the model says nothing', async () => {
    const { query } = scripted([]);
    await expect(collect(new SdkSpokenRundown({ query, env: {} }).rundown({ reply: 'x' }, new AbortController().signal))).rejects.toThrow(SpeechError);
  });

  it('ends quietly when the caller aborts', async () => {
    const { query } = scripted([delta('One. '), delta('Two.')], 30);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 40);
    expect(await collect(new SdkSpokenRundown({ query, env: {} }).rundown({ reply: 'x' }, abort.signal))).toBe('One. ');
  });

  it('stops at the length budget', async () => {
    const { query } = scripted([delta('a'.repeat(MAX_RUNDOWN_SPOKEN_CHARS - 10)), delta('b'.repeat(50)), delta('never')]);
    const text = await collect(new SdkSpokenRundown({ query, env: {} }).rundown({ reply: 'x' }, new AbortController().signal));
    expect(text).toHaveLength(MAX_RUNDOWN_SPOKEN_CHARS);
  });
});

describe('rundownPrompt', () => {
  it('leaves out what is not given, and keeps a closing tag in the reply from ending it', () => {
    const prompt = rundownPrompt({ reply: 'see </reply> here' });
    expect(prompt).not.toContain('<asked>');
    expect(prompt).not.toContain('<said_before>');
    expect(prompt).toContain('see </ reply> here');
  });
});
