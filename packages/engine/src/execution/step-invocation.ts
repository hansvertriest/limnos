/**
 * @entity step-invocation
 * @holds Internal. Everything an executor needs and nothing more: kind settings (model, tools, permissionMode, maxTurns, env), the rendered prompt or command, the instructions path, the context bundle (ordered list of label + path, extra context included), cwd, the output dir, the declared output files (agent) and the repo folders.
 * @invariant Fully resolved: an executor never sees the pipeline, the run or git.
 * @invariant The context bundle only holds paths of files inside the run folder or the workspace.
 */
export type StepInvocation = AgentInvocation | CommandInvocation;

/** @entity step-invocation */
export interface InvocationBase {
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly outputDir: string;
  /** Worktree folder of each repo, by repo name. */
  readonly repoDirs: Readonly<Record<string, string>>;
  readonly context: readonly ContextEntry[];
}

/** @entity step-invocation */
export interface CommandInvocation extends InvocationBase {
  readonly kind: 'command';
  readonly command: string;
}

/** @entity step-invocation */
export interface AgentInvocation extends InvocationBase {
  readonly kind: 'agent';
  readonly prompt: string;
  readonly instructionsPath?: string;
  readonly model?: string;
  readonly tools?: readonly string[];
  readonly permissionMode: string;
  readonly maxTurns?: number;
  /** The step's declared output files, relative to the output dir; the implicit summary is not one. */
  readonly outputs: readonly string[];
}

/**
 * One entry of a context bundle: a label for the prompt and the path the agent reads.
 * @entity step-invocation
 */
export interface ContextEntry {
  readonly label: string;
  readonly path: string;
  /** Set on the user's extra context, which no YAML declares. */
  readonly extra?: true;
}
