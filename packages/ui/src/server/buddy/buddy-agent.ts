/**
 * @mechanic buddy-agent
 * @responsibility Run one turn of the Review Buddy as an Agent SDK session: read-only code tools, the fix tools, and the reply streamed as text deltas.
 * @hides An Adapter over the SDK's `query()`. Hides the session options (the system prompt as given, no machine settings, only Read, Grep and Glob, kept inside the turn's working folder and read roots by a PreToolUse hook that resolves symlinks, plus the in-process `review` MCP server, nobody to approve so everything else is denied, partial messages on), mapping stream events to text deltas and tool calls, resuming the session by id and falling back to a fresh session with a recap when it can't be resumed, aborting, and the zod schemas of the fix tools.
 * @interface run(turn, sink, signal) → { ok, sessionId?, error? }; the turn carries the prompts, the working folder and read roots its subject source gave, the session to resume and the toolset that handles the fix tools.
 * @dependsOn ui-api-contract
 * @rejected A long-lived streaming-input session per review: it dies with the server, while resume-by-id survives a restart and a turn is one request.
 * @invariant The buddy never writes: its only built-in tools are Read, Grep and Glob, they never read outside the turn's working folder and read roots (a PR's checkout, or a step's output folder, plus the run's pipeline snapshot, inputs and outputs), and the fix tools change the fix list, never code, outputs or the pipeline.
 */
import { createSdkMcpServer, query as sdkQuery, tool } from '@anthropic-ai/claude-agent-sdk';
import type { HookCallback, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { FixDraft } from '../../contract/ui-api-contract.js';
import { CODE_TOOLS, checkReadInside } from './checkout-read-guard.js';

/** What the fix tools do; the buddy service implements it. Each answers the text the agent reads back. */
export interface BuddyToolset {
  proposeFix(draft: FixDraft): Promise<string>;
  logFix(input: { readonly proposal?: string; readonly draft?: FixDraft }): Promise<string>;
  finishReview(summary: string): Promise<string>;
  showDiff(file: string): Promise<string>;
  /** One step's transcript, trimmed; `step` in user form (`build:02/implement`). */
  stepTranscript(step: string): Promise<string>;
}

export interface BuddyTurn {
  readonly systemPrompt: string;
  readonly prompt: string;
  /** The folder the agent works in, read only, as the subject source gave it: a PR's head checkout, a step's output folder. */
  readonly cwd: string;
  /** What else it may read, read only, as the subject source gave it: the run's pipeline snapshot, its input copies and its nodes' output folders, and for a step its context files and the run's repos (folders or files, absolute). */
  readonly readRoots?: readonly string[];
  /** The session to resume; none on the first turn. */
  readonly sessionId?: string;
  /** Put before the prompt when `sessionId` can't be resumed: the subject and the conversation so far. */
  readonly recap: string;
  readonly tools: BuddyToolset;
}

/** Where a turn's output goes as it happens. */
export interface BuddyTurnSink {
  text(delta: string): void;
  /** A tool call started (built-in or fix tool), by its short name. */
  toolUse(name: string): void;
}

export interface BuddyTurnResult {
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly error?: string;
}

/** Runs buddy turns. The seam tests replace with a scripted fake. */
export interface BuddyAgent {
  run(turn: BuddyTurn, sink: BuddyTurnSink, signal: AbortSignal): Promise<BuddyTurnResult>;
}

/** The SDK's `query()`, as a seam. */
export type BuddyQuery = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

export interface SdkBuddyAgentOptions {
  readonly model?: string;
  readonly maxTurns?: number;
}

const CLIENT_APP = 'limnos-ui/0.0.0';
const SERVER = 'review';
const FIX_TOOLS = ['propose_fix', 'propose_pipeline_fix', 'log_fix', 'finish_review', 'show_diff', 'step_transcript'];

const draftShape = {
  file: z.string().optional().describe('Path of the file in the repo, as in the PR'),
  symbol: z.string().optional().describe('The symbol, e.g. OrdersService.create'),
  line: z.number().int().positive().optional().describe('1-based line on the head side (of a step output: of its text)'),
  output: z.string().optional().describe('In a step\'s review: the name of the step output it points at (`plan`, `summary`)'),
  problem: z.string().describe('What is wrong, in one or two sentences'),
  fix: z.string().describe('What to change, concrete enough for an agent to act on'),
  priority: z.enum(['must', 'nice']).describe('must: fix before merging; nice: worth doing'),
};

const pipelineShape = {
  target: z.string().describe('The file to change: `pipeline.yaml`, or a file it references as written in it (`context/implement.md`)'),
  step: z.string().describe('The step it concerns, by id (a stack\'s sub-step by its own id)'),
  diff: z.string().describe('A unified diff of target against the run\'s snapshot copy: `--- a/<target>`, `+++ b/<target>`, then `@@ -l,n +l,n @@` hunks with three lines of context'),
  problem: z.string().describe('What in the pipeline let this happen, in one or two sentences'),
  fix: z.string().describe('The change in one line (the diff says it exactly)'),
  priority: z.enum(['must', 'nice']).describe('must: the rerun needs it; nice: worth doing'),
};

/** The Review Buddy on the Claude Agent SDK. */
export class SdkBuddyAgent implements BuddyAgent {
  constructor(
    private readonly options: SdkBuddyAgentOptions = {},
    private readonly query: BuddyQuery = sdkQuery,
    private readonly baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  public async run(turn: BuddyTurn, sink: BuddyTurnSink, signal: AbortSignal): Promise<BuddyTurnResult> {
    if (turn.sessionId !== undefined) {
      const resumed = await this.attempt(turn, turn.prompt, turn.sessionId, sink, signal);
      if (resumed.kind !== 'not-resumed') {
        return resumed.result;
      }
    }
    const prompt = turn.sessionId !== undefined ? `${turn.recap}\n\n${turn.prompt}` : turn.prompt;
    const fresh = await this.attempt(turn, prompt, undefined, sink, signal);
    return fresh.kind === 'not-resumed' ? { ok: false, error: fresh.error } : fresh.result;
  }

  /** One `query()`; a resume that fails before any output is reported as not resumed. */
  private async attempt(turn: BuddyTurn, prompt: string, resume: string | undefined, sink: BuddyTurnSink, signal: AbortSignal):
  Promise<{ readonly kind: 'done'; readonly result: BuddyTurnResult } | { readonly kind: 'not-resumed'; readonly error: string }> {
    const abort = new AbortController();
    const onAbort = (): void => abort.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let sessionId: string | undefined;
    let output = false;
    try {
      for await (const message of this.query({ prompt, options: this.sessionOptions(turn, resume, abort) })) {
        if (abort.signal.aborted) {
          break;
        }
        sessionId = sessionOf(message) ?? sessionId;
        if (message.type === 'stream_event') {
          const delta = textDelta(message.event);
          if (delta !== undefined && delta !== '') {
            output = true;
            sink.text(delta);
          }
        } else if (message.type === 'assistant') {
          for (const name of toolNames(message.message.content)) {
            output = true;
            sink.toolUse(name);
          }
        } else if (message.type === 'result') {
          if (message.is_error) {
            const error = message.subtype === 'success' ? message.result : (message.errors ?? []).join('; ') || message.subtype;
            if (resume !== undefined && !output) {
              return { kind: 'not-resumed', error };
            }
            return { kind: 'done', result: { ok: false, error, ...sessionId !== undefined ? { sessionId } : {} } };
          }
        }
      }
    } catch (error) {
      if (abort.signal.aborted) {
        return { kind: 'done', result: { ok: false, error: 'stopped', ...sessionId !== undefined ? { sessionId } : {} } };
      }
      if (resume !== undefined && !output) {
        return { kind: 'not-resumed', error: messageOf(error) };
      }
      return { kind: 'done', result: { ok: false, error: `the buddy session failed: ${messageOf(error)}`, ...sessionId !== undefined ? { sessionId } : {} } };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    if (abort.signal.aborted) {
      return { kind: 'done', result: { ok: false, error: 'stopped', ...sessionId !== undefined ? { sessionId } : {} } };
    }
    return { kind: 'done', result: { ok: true, ...sessionId !== undefined ? { sessionId } : {} } };
  }

  private sessionOptions(turn: BuddyTurn, resume: string | undefined, abortController: AbortController): Options {
    const env = { ...this.baseEnv };
    delete env['GIT_DIR'];
    delete env['GIT_WORK_TREE'];
    delete env['GIT_INDEX_FILE'];
    return {
      cwd: turn.cwd,
      systemPrompt: turn.systemPrompt,
      settingSources: [],
      permissionMode: 'default',
      permissionPrompts: 'none',
      tools: [...CODE_TOOLS],
      // The code tools are not in allowedTools: a bare rule there allows every path. The hook allows
      // them only inside the checkout instead.
      allowedTools: FIX_TOOLS.map(name => `mcp__${SERVER}__${name}`),
      hooks: { PreToolUse: [{ matcher: CODE_TOOLS.join('|'), hooks: [readGuard(turn.cwd, turn.readRoots ?? [])], onFailure: 'block' }] },
      mcpServers: { [SERVER]: fixServer(turn.tools) },
      includePartialMessages: true,
      maxTurns: this.options.maxTurns ?? 40,
      ...this.options.model !== undefined ? { model: this.options.model } : {},
      ...resume !== undefined ? { resume } : {},
      abortController,
      env: { ...env, CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP },
    };
  }
}

/** The PreToolUse hook that keeps Read, Grep and Glob inside the checkout and the extra read-only roots, symlinks included. */
export function readGuard(root: string, extraRoots: readonly string[] = []): HookCallback {
  return async input => {
    if (input.hook_event_name !== 'PreToolUse') {
      return {};
    }
    const decision = await checkReadInside(root, input.tool_name, input.tool_input, extraRoots);
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision.allow ? 'allow' : 'deny',
        ...decision.allow ? {} : { permissionDecisionReason: decision.reason },
      },
    };
  };
}

/** The in-process MCP server with the fix tools. */
function fixServer(tools: BuddyToolset): ReturnType<typeof createSdkMcpServer> {
  return createSdkMcpServer({
    name: SERVER,
    version: '1.0.0',
    tools: [
      tool(
        'propose_fix',
        'Propose a fix to the user. It shows as a card with Log fix and No change; only the user decides. Answers the proposal id.',
        draftShape,
        async args => answer(await tools.proposeFix(draftOf(args))),
      ),
      tool(
        'propose_pipeline_fix',
        'Propose a change to the run\'s pipeline (its YAML or a context file it references) so the next run gets it right. It shows as a card with Log fix and No change; only the user decides. The diff is checked: it must apply to the run\'s snapshot and keep the pipeline valid. A logged pipeline fix means the rerun is a Reforge with the suggested pipeline. Answers the proposal id.',
        pipelineShape,
        async args => answer(await tools.proposeFix(pipelineDraftOf(args))),
      ),
      tool(
        'log_fix',
        'Log a fix the user agreed to in words ("yes, log it"). Pass the proposal id of the card they agreed to, or the fix itself when there was no card. Never log a fix the user did not agree to.',
        { proposal: z.string().optional().describe('The id of the proposal card, e.g. p2'), ...partial(draftShape) },
        async args => answer(await tools.logFix({
          ...args.proposal !== undefined ? { proposal: args.proposal } : {},
          ...args.problem !== undefined && args.fix !== undefined && args.priority !== undefined ? { draft: draftOf({ ...args, problem: args.problem, fix: args.fix, priority: args.priority }) } : {},
        })),
      ),
      tool(
        'finish_review',
        'Finish the review once the user says they are done. The UI then shows the whole fix list under your summary. Pending proposals are dropped, so ask about them first.',
        { summary: z.string().describe('One or two sentences: how the review went and how many fixes there are') },
        async args => answer(await tools.finishReview(args.summary)),
      ),
      tool(
        'show_diff',
        'The diff of one file in this PR (base to head), with the step that made each hunk.',
        { file: z.string().describe('Path of the file in the repo') },
        async args => answer(await tools.showDiff(args.file)),
      ),
      tool(
        'step_transcript',
        'The transcript of one step of the run (trimmed to its last entries): what its agent did and said, or a command\'s output. Read-only.',
        { step: z.string().describe('The step\'s address: `plan`, or a stack\'s sub-step per slice, `build:02/implement`') },
        async args => answer(await tools.stepTranscript(args.step)),
      ),
    ],
  });
}

function partial<T extends Record<string, z.ZodType>>(shape: T): { [K in keyof T]: z.ZodOptional<T[K]> } {
  return Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, value.optional()])) as { [K in keyof T]: z.ZodOptional<T[K]> };
}

function draftOf(args: { file?: string | undefined; symbol?: string | undefined; line?: number | undefined; problem: string; fix: string; priority: 'must' | 'nice' }): FixDraft {
  return {
    ...args.file !== undefined ? { file: args.file } : {},
    ...args.symbol !== undefined ? { symbol: args.symbol } : {},
    ...args.line !== undefined ? { line: args.line } : {},
    problem: args.problem,
    fix: args.fix,
    priority: args.priority,
  };
}

function pipelineDraftOf(args: { target: string; step: string; diff: string; problem: string; fix: string; priority: 'must' | 'nice' }): FixDraft {
  return { kind: 'pipeline', pipeline: { target: args.target, step: args.step, diff: args.diff }, problem: args.problem, fix: args.fix, priority: args.priority };
}

function answer(text: string): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text }] };
}

function sessionOf(message: SDKMessage): string | undefined {
  const id = (message as { session_id?: unknown }).session_id;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

function textDelta(event: unknown): string | undefined {
  const e = event as { type?: string; delta?: { type?: string; text?: unknown } };
  return e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string' ? e.delta.text : undefined;
}

/** The tool calls in an assistant message, by short name (`mcp__review__propose_fix` → `propose_fix`). */
function toolNames(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  return content
    .filter((block): block is { type: 'tool_use'; name: string } => (block as { type?: unknown }).type === 'tool_use' && typeof (block as { name?: unknown }).name === 'string')
    .map(block => block.name.replace(`mcp__${SERVER}__`, ''));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
