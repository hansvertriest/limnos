import type { TokenUsage } from '../run/step-run.js';

/**
 * @entity step-result
 * @holds Internal. What an executor reports: ok or failed, error, the final message (agent), exit code (command), cost, tokens, duration.
 */
export interface StepResult {
  readonly ok: boolean;
  readonly error?: string;
  /** An agent's final message; becomes its `summary` output. */
  readonly finalMessage?: string;
  readonly exitCode?: number;
  readonly costUsd?: number;
  readonly tokens?: TokenUsage;
  readonly durationMs: number;
}
