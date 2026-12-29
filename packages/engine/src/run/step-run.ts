/**
 * @entity step-run
 * @holds The state of one node (status.json): its step-path, kind, status (pending, running, succeeded, failed, reused, skipped), its run order (fractional for sub-nodes, so a stack's nodes sort between its neighbours), start/finish, duration, cost, tokens and turns (agent), exit code (command), output paths by name, the commit SHA per repo, its fingerprint ({hash, components}), error, for reused nodes the run it came from, and for patched nodes `patchedFrom` (the run whose result it patched), the commits it replayed per repo and the replay conflicts it resolved (repo, files); for agent nodes the node repos it ran with; and the step's own warnings (`warnings`), absent when there are none.
 * @invariant A reused node keeps its parent's outputs, transcript and fingerprint byte for byte.
 * @invariant succeeded means its declared outputs exist and validated and its commit policy held.
 * @dependsOn step-path, fingerprint
 */
import type { Fingerprint } from '../fingerprint/fingerprint.js';

export interface StepRun {
  /** The node's step-path in storage form, e.g. `lint` or `build/02-auth-api/implement`. */
  readonly path: string;
  readonly kind: 'agent' | 'command' | 'stack';
  readonly status: StepStatus;
  /** Position of the node in the run, so a reader can list nodes in run order. */
  readonly order: number;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly costUsd?: number;
  readonly tokens?: TokenUsage;
  /** Agent steps: the number of turns the session took. */
  readonly turns?: number;
  readonly exitCode?: number;
  /** Absolute output paths by output name. */
  readonly outputs: Readonly<Record<string, string>>;
  /** Commit SHAs this node made, by repo name. */
  readonly commits: Readonly<Record<string, string>>;
  /** What determined the result, computed before the step executes; rerun compares it. */
  readonly fingerprint?: Fingerprint;
  readonly error?: string;
  /** For a reused node: the run it was copied from. */
  readonly reusedFrom?: string;
  /** For a patched node: the run whose result it patched. */
  readonly patchedFrom?: string;
  /** For a patched node: the parent's commits it replayed, per repo, oldest first. */
  readonly replayed?: Readonly<Record<string, readonly string[]>>;
  /** For a patched node: the replay conflicts it resolved. */
  readonly resolvedConflicts?: readonly ResolvedConflict[];
  /** Agent steps: the node's repos (whose repo context it was given), in the run's repo order. Absent on older runs. */
  readonly repos?: readonly string[];
  /** The step's own warnings, in the order given; absent when there are none. A stack has none of its own. Copied with a reused node; a patched or fresh node starts empty. */
  readonly warnings?: readonly string[];
}

/**
 * A replay conflict a patched node resolved: the repo and the files that conflicted.
 * @entity step-run
 */
export interface ResolvedConflict {
  readonly repo: string;
  readonly files: readonly string[];
}

/** @entity step-run */
export type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'reused' | 'skipped';

/** @entity step-run */
export interface TokenUsage {
  readonly input: number;
  readonly output: number;
  /** Agent steps: input tokens read from and written to the prompt cache. */
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}
