// Test helpers: scripted Agent SDK messages for a fake `query()`. Never calls a real model.
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

/** An assistant message holding the given content blocks. */
export function assistant(...content: readonly unknown[]): SDKMessage {
  return { type: 'assistant', message: { content }, parent_tool_use_id: null } as unknown as SDKMessage;
}

/** A user message holding tool results. */
export function toolResults(...content: readonly unknown[]): SDKMessage {
  return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null } as unknown as SDKMessage;
}

export interface ResultShape {
  readonly subtype?: 'success' | 'error_max_turns' | 'error_during_execution';
  readonly isError?: boolean;
  readonly costUsd?: number;
  readonly turns?: number;
  readonly errors?: readonly string[];
}

/** A result message; `final` is the agent's final text on success. */
export function result(final: string, shape: ResultShape = {}): SDKMessage {
  return {
    type: 'result',
    subtype: shape.subtype ?? 'success',
    is_error: shape.isError ?? false,
    result: final,
    num_turns: shape.turns ?? 1,
    total_cost_usd: shape.costUsd ?? 0.01,
    duration_ms: 5,
    usage: { input_tokens: 10, output_tokens: 20 },
    modelUsage: {
      'claude-haiku': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 7, cacheCreationInputTokens: 3 },
      'claude-sonnet': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    },
    errors: shape.errors ?? [],
  } as unknown as SDKMessage;
}

/** A short session: one text block, one tool call, then the result. */
export async function* scriptedSession(final: string, shape: ResultShape = {}): AsyncGenerator<SDKMessage> {
  await Promise.resolve();
  yield assistant({ type: 'text', text: 'working on it' }, { type: 'tool_use', name: 'Write', input: { file_path: 'out/x.md' } });
  yield result(final, shape);
}
