/**
 * @mechanic agent-step-executor
 * @responsibility Run an agent step as one fresh Agent SDK session.
 * @hides A step-executor (Adapter over the Agent SDK `query()`). Hides the SDK: building the system prompt from the instructions file, composing the task message from the prompt (opened, for a patched node, by the patch preamble and, when its replay conflicted, a conflict section before it: the only place that wording lives), the context paths, the output dir and the repo folders, permissionMode acceptEdits with the tools allowlist, model and maxTurns, mapping SDK messages to sink entries, the in-process MCP server `limnos` with its `warn({ message })` tool in every session (always allowed whatever the allowlist or permission mode; its description is the only wording about it; it answers "recorded" or why the warning was dropped, never an error), reading cost, tokens and the final message from the result, and aborting the session when the run is cancelled.
 * @interface step-invocation + sink → step-result (final message becomes the summary).
 * @dependsOn step-executor, step-invocation, step-result, step-run, git-client
 * @rejected Calling the SDK from the step-runner: SDK types would leak into the lifecycle and tests would need a live model.
 * @invariant Context reaches the agent only as paths in the task message, never as inlined content (r7).
 * @invariant Nobody can approve a tool call: anything the permission mode and the allowlist don't allow is denied.
 */
import { readFile } from 'node:fs/promises';
import { createSdkMcpServer, query as sdkQuery, tool } from '@anthropic-ai/claude-agent-sdk';
import type { Options, PermissionMode, SDKMessage, SDKResultMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { withoutLeakyGitEnv } from '../git/git-client.js';
import type { TokenUsage } from '../run/step-run.js';
import { CANCELLED_ERROR } from './step-executor.js';
import type { ExecutionSink, StepExecutor } from './step-executor.js';
import type { AgentInvocation, StepInvocation } from './step-invocation.js';
import type { StepResult } from './step-result.js';

/** The seam over the SDK's `query()`: tests pass a fake that yields scripted messages. */
export type QueryFunction = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

/** Identifies Limnos in the SDK's User-Agent. */
const CLIENT_APP = 'limnos/0.0.0';
const TOOL_INPUT_LIMIT = 200;
/** The in-process MCP server every session gets, and its warn tool's full name. */
export const LIMNOS_SERVER = 'limnos';
export const WARN_TOOL = `mcp__${LIMNOS_SERVER}__warn`;
/** The only wording about warnings the agent gets (r22): the instructions file says when to call it. */
const WARN_DESCRIPTION = 'Record a warning about this step\'s own work: something that does not block the step but is not going optimally (for example "too many open questions"). It never fails or stops the step. Give one short sentence per warning. Answers "recorded", or why the warning was not kept.';

/** The warn tool of one session: hands the raw text to the sink and answers what became of it, never an error (r19). */
export function warnTool(sink: ExecutionSink): SdkMcpToolDefinition<{ message: z.ZodString }> {
  return tool('warn', WARN_DESCRIPTION, { message: z.string().describe('The warning, one short sentence') }, async args => {
    let text: string;
    try {
      const outcome = await sink.warning(args.message);
      text = outcome.kept ? 'recorded' : `not recorded: ${outcome.reason}`;
    } catch (error) {
      text = `not recorded: ${messageOf(error)}`;
    }
    return { content: [{ type: 'text', text }] };
  }, { annotations: { readOnlyHint: true }, alwaysLoad: true });
}

export class AgentStepExecutor implements StepExecutor {
  constructor(
    private readonly query: QueryFunction = sdkQuery,
    private readonly baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  public async execute(invocation: StepInvocation, sink: ExecutionSink, signal?: AbortSignal): Promise<StepResult> {
    if (invocation.kind !== 'agent') {
      return { ok: false, error: `the agent executor can't run a ${invocation.kind} step`, durationMs: 0 };
    }
    if (signal?.aborted === true) {
      return { ok: false, error: CANCELLED_ERROR, durationMs: 0 };
    }
    const started = Date.now();
    const abort = new AbortController();
    const onAbort = (): void => abort.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.session(invocation, sink, abort, started);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async session(invocation: AgentInvocation, sink: ExecutionSink, abort: AbortController, started: number): Promise<StepResult> {
    let options: Options;
    try {
      options = { ...await this.options(invocation, sink), abortController: abort };
    } catch (error) {
      return { ok: false, error: `could not read the instructions: ${messageOf(error)}`, durationMs: Date.now() - started };
    }
    let result: SDKResultMessage | undefined;
    try {
      for await (const message of this.query({ prompt: taskMessage(invocation), options })) {
        if (abort.signal.aborted) {
          break;
        }
        if (message.type === 'result') {
          result = message;
        } else {
          forward(message, sink);
        }
      }
    } catch (error) {
      if (abort.signal.aborted) {
        return { ok: false, error: CANCELLED_ERROR, durationMs: Date.now() - started, ...result !== undefined ? usage(result) : {} };
      }
      return { ok: false, error: `the agent session failed: ${messageOf(error)}`, durationMs: Date.now() - started, ...result !== undefined ? usage(result) : {} };
    }
    if (abort.signal.aborted) {
      return { ok: false, error: CANCELLED_ERROR, durationMs: Date.now() - started, ...result !== undefined ? usage(result) : {} };
    }
    if (result === undefined) {
      return { ok: false, error: 'the agent session ended without a result', durationMs: Date.now() - started };
    }
    return toStepResult(result, invocation, Date.now() - started);
  }

  /**
   * The session options. Choices, kept here so they're reviewable in one place:
   * - System prompt: Claude Code's default prompt with the instructions file appended, so the agent
   *   keeps its knowledge of the tools and the working directory and the playbook comes on top.
   * - `settingSources: []`: no user, project or local settings (and no CLAUDE.md, hooks or
   *   permission rules) from the machine, so a run behaves the same everywhere.
   * - `permissionPrompts: 'none'`: nobody is there to approve, so whatever the permission mode and
   *   the `tools` allowlist don't allow is denied right away.
   * - `env` replaces the session's environment in the SDK, so the base env is merged in first.
   * - The `limnos` server's warn tool is always there and always allowed (r22): `tools` only
   *   picks built-in tools, and the warn tool is added to `allowedTools` whatever the allowlist
   *   and the permission mode, so pipelines never declare it. `alwaysLoad` keeps it in the prompt
   *   instead of deferring it behind ToolSearch (which a `tools` allowlist usually leaves out), and
   *   `readOnlyHint` keeps plan mode from blocking it.
   */
  private async options(invocation: AgentInvocation, sink: ExecutionSink): Promise<Options> {
    const instructions = invocation.instructionsPath !== undefined ? await readFile(invocation.instructionsPath, 'utf8') : undefined;
    const permissionMode = invocation.permissionMode as PermissionMode;
    return {
      cwd: invocation.cwd,
      systemPrompt: { type: 'preset', preset: 'claude_code', ...instructions !== undefined ? { append: instructions } : {} },
      settingSources: [],
      permissionMode,
      ...permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {},
      permissionPrompts: 'none',
      ...invocation.tools !== undefined ? { tools: [...invocation.tools] } : {},
      allowedTools: [...invocation.tools ?? [], WARN_TOOL],
      mcpServers: { [LIMNOS_SERVER]: createSdkMcpServer({ name: LIMNOS_SERVER, version: '1.0.0', tools: [warnTool(sink)], alwaysLoad: true }) },
      ...invocation.model !== undefined ? { model: invocation.model } : {},
      ...invocation.maxTurns !== undefined ? { maxTurns: invocation.maxTurns } : {},
      env: { ...withoutLeakyGitEnv(this.baseEnv), CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP, ...invocation.env },
    };
  }
}

/** The prompt plus where things are. Context is listed as paths only (r7). */
export function taskMessage(invocation: AgentInvocation): string {
  const lines = [...patchSections(invocation), invocation.prompt.trim(), ''];
  if (invocation.context.length > 0) {
    lines.push('## Context', 'Read these files yourself as you need them:');
    lines.push(...invocation.context.map(entry => `- ${entry.label}: ${entry.path}`), '');
  }
  const repos = Object.entries(invocation.repoDirs);
  if (repos.length > 0) {
    lines.push('## Repos', 'Each repo is a git worktree; edit the code there:');
    lines.push(...repos.map(([name, dir]) => `- ${name}: ${dir}`), '');
  }
  lines.push('## Output');
  if (invocation.outputs.length > 0) {
    lines.push(`Write exactly these files into the output dir ${invocation.outputDir}:`);
    lines.push(...invocation.outputs.map(file => `- ${file}`));
  } else {
    lines.push(`This step declares no output files: leave the output dir ${invocation.outputDir} empty.`);
  }
  lines.push(
    'Only the declared outputs go in the output dir. Code changes belong in the repos above: never copy',
    'code or other files into the output dir. Your final message is saved as the step\'s summary.',
  );
  return lines.join('\n');
}

/**
 * A patched node's opening: a conflict section first when its replay conflicted, then the patch
 * preamble. The only place this wording lives (r15, r19); the invocation carries the facts.
 */
function patchSections(invocation: AgentInvocation): string[] {
  const patch = invocation.patch;
  if (patch === undefined) {
    return [];
  }
  const lines: string[] = [];
  if (patch.conflicts.length > 0) {
    const where = patch.conflicts.map(conflict => `${conflict.repo}: ${conflict.files.join(', ')}`).join('; ');
    lines.push(
      '## Replay conflict',
      `Replaying your previous commits onto the new base conflicted in ${where}. Resolve these conflicts first, keeping the intent of both sides, then apply the context. A conflicted file without markers (binary, or deleted on one side) stays unresolved until you change it, or run \`git add\` or \`git rm\` on it to keep it as it is. Don't commit or run git cherry-pick/merge yourself: limnos commits your work.`,
      '',
    );
  }
  // Only the extra-context entries are the user's patch notes; repo and declared context are what the step always gets.
  const added = invocation.context.filter(entry => entry.origin === 'extra-context').map(entry => entry.label);
  const notes = added.length > 0
    ? `The user added this context for the patch, listed under Context below: ${added.join('; ')}. Change the existing work to take it into account instead of starting over; the rest of the context is what this step is always given.`
    : 'Change the existing work instead of starting over.';
  lines.push(
    '## Patch',
    `You already ran this step in run ${patch.previousRun}. Its result is in the code on this branch and in your previous outputs, listed under Context below and already in your output dir. ${notes}`,
    '',
  );
  return lines;
}

/** Agent text and tool activity go to the sink; everything else stays inside the adapter. */
function forward(message: SDKMessage, sink: ExecutionSink): void {
  if (message.type === 'assistant') {
    for (const block of message.message.content) {
      if (block.type === 'text' && block.text.trim() !== '') {
        sink.message('assistant', block.text);
      } else if (block.type === 'tool_use') {
        sink.message('tool', `${block.name} ${describeInput(block.input)}`.trim());
      }
    }
    return;
  }
  if (message.type === 'user' && Array.isArray(message.message.content)) {
    for (const block of message.message.content) {
      if (block.type === 'tool_result' && block.is_error === true) {
        sink.message('tool', `tool error: ${truncate(textOf(block.content))}`);
      }
    }
  }
}

function toStepResult(result: SDKResultMessage, invocation: AgentInvocation, durationMs: number): StepResult {
  const measured = { durationMs, ...usage(result) };
  if (result.subtype === 'success') {
    if (result.is_error) {
      return { ok: false, error: `the agent session ended with an error: ${result.result}`, ...measured };
    }
    return { ok: true, finalMessage: result.result, ...measured };
  }
  if (result.subtype === 'error_max_turns') {
    return { ok: false, error: `the agent hit maxTurns (${invocation.maxTurns ?? result.num_turns}) before it finished`, ...measured };
  }
  const reasons = result.errors.length > 0 ? `: ${result.errors.join('; ')}` : '';
  return { ok: false, error: `the agent session failed (${result.subtype})${reasons}`, ...measured };
}

/** Cost, tokens across every model the session used, and turns. */
function usage(result: SDKResultMessage): Pick<StepResult, 'costUsd' | 'tokens' | 'turns'> {
  const models = Object.values(result.modelUsage ?? {});
  const tokens: TokenUsage = models.length > 0
    ? {
      input: sum(models.map(m => m.inputTokens)),
      output: sum(models.map(m => m.outputTokens)),
      cacheRead: sum(models.map(m => m.cacheReadInputTokens)),
      cacheWrite: sum(models.map(m => m.cacheCreationInputTokens)),
    }
    : { input: result.usage.input_tokens, output: result.usage.output_tokens };
  return { costUsd: result.total_cost_usd, tokens, turns: result.num_turns };
}

function describeInput(input: unknown): string {
  if (typeof input !== 'object' || input === null) {
    return '';
  }
  const fields = input as Record<string, unknown>;
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url']) {
    const value = fields[key];
    if (typeof value === 'string') {
      return truncate(value);
    }
  }
  return truncate(JSON.stringify(input));
}

function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part: unknown) => (typeof part === 'object' && part !== null && 'text' in part ? String(part.text) : '')).join(' ');
  }
  return '';
}

function truncate(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > TOOL_INPUT_LIMIT ? `${flat.slice(0, TOOL_INPUT_LIMIT)}…` : flat;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
