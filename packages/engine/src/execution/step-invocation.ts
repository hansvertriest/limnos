/**
 * @entity step-invocation
 * @holds Internal. Everything an executor needs and nothing more: kind settings (model, tools, permissionMode, maxTurns, env), the rendered prompt or command, the instructions path, the context bundle (ordered list of label + path + origin: repo context, declared, extra context or previous output), cwd, the output dir, the declared output files (agent), the repo folders, and for a patched agent node the patch facts (previous run id, previous output names, and per conflicted repo the replay conflict: its files and the replayed commits). Facts only, never wording.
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
  /** A patched node: what it patches. Facts only; agent-step-executor words them (r15). */
  readonly patch?: PatchFacts;
}

/**
 * What a patched agent node patches: the run it ran in before, the names of its previous outputs
 * (seeded into the output dir and listed in the context), and per repo a replay conflict left in
 * the worktree for it to resolve.
 * @entity step-invocation
 */
export interface PatchFacts {
  readonly previousRun: string;
  readonly previousOutputs: readonly string[];
  readonly conflicts: readonly ConflictFact[];
}

/** @entity step-invocation */
export interface ConflictFact {
  readonly repo: string;
  readonly files: readonly string[];
  /** The replayed commits, oldest first. */
  readonly commits: readonly string[];
}

/**
 * One entry of a context bundle: a label for the prompt and the path the agent reads.
 * @entity step-invocation
 */
export interface ContextEntry {
  readonly label: string;
  readonly path: string;
  /** Where the entry comes from; the fingerprint tells its components apart by this, never by the label. */
  readonly origin: ContextOrigin;
}

/**
 * The origin of a bundle entry: a git input's repo context, a source the step declares, the user's
 * extra context, or a patched node's previous output (which counts as the fingerprint's `basis`).
 * @entity step-invocation
 */
export type ContextOrigin = 'repo-context' | 'declared' | 'extra-context' | 'previous-output';
