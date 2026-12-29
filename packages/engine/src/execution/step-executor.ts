/**
 * @mechanic step-executor
 * @responsibility Define how one resolved step is executed, independent of its kind.
 * @hides A Strategy interface plus a registry (Factory) by step kind. Hides which executor runs a kind; the step-runner never branches on kind.
 * @interface execute(step-invocation, sink, abort signal?) → step-result, where sink receives message and log entries as they happen and the step's raw warnings (warning(raw) → kept | dropped(reason)); an aborted signal stops the step and fails it as cancelled. Registry: executorFor(kind) → executor or an error.
 * @dependsOn step-invocation, step-result, engine-event, step-warnings
 * @rejected A switch on kind inside the runner: every new kind (later: loop, checks) edits the runner.
 */
import type { LogStream } from '../events/engine-event.js';
import type { StepInvocation } from './step-invocation.js';
import type { StepResult } from './step-result.js';
import type { WarningOutcome } from '../warnings/step-warnings.js';

/** Receives what a step produces while it runs. */
export interface ExecutionSink {
  log(stream: LogStream, text: string): void;
  message(role: 'assistant' | 'tool', text: string): void;
  /**
   * A warning the step gives about its own work, as raw text. It never fails or blocks the step
   * (r19); the answer says whether it was kept or why it was dropped (step-warnings decides).
   */
  warning(raw: string): Promise<WarningOutcome>;
}

/** The error of a step that was stopped because its run was cancelled. */
export const CANCELLED_ERROR = 'cancelled';

/**
 * The abort reason of a cancelled run's signal. A cancel first asks the current step to stop; a
 * forced cancel (a second request) asks executors to kill it at once instead of after their grace
 * period.
 */
export class CancelRequest {
  private forced = false;
  private readonly listeners = new Set<() => void>();

  public get isForced(): boolean {
    return this.forced;
  }

  public force(): void {
    if (this.forced) {
      return;
    }
    this.forced = true;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  /** Calls `listener` when the cancel is forced (at once if it already is); returns an unsubscribe. */
  public onForce(listener: () => void): () => void {
    if (this.forced) {
      listener();
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/** Runs one kind of step (Strategy). Sees only the invocation and the sink (r6). */
export interface StepExecutor {
  /** When `signal` aborts, the executor stops the step and resolves to a failed result with {@link CANCELLED_ERROR}. */
  execute(invocation: StepInvocation, sink: ExecutionSink, signal?: AbortSignal): Promise<StepResult>;
}

export type ExecutableKind = StepInvocation['kind'];

const NOT_AVAILABLE: Readonly<Record<ExecutableKind, string>> = {
  agent: 'agent executor not available',
  command: 'command executor not available',
};

/** Finds the executor of a step kind (Factory over registered strategies). */
export class ExecutorRegistry {
  private readonly executors: Map<ExecutableKind, StepExecutor>;

  constructor(executors: Partial<Record<ExecutableKind, StepExecutor>>) {
    this.executors = new Map(Object.entries(executors) as [ExecutableKind, StepExecutor][]);
  }

  public executorFor(kind: ExecutableKind): { ok: true; executor: StepExecutor } | { ok: false; error: string } {
    const executor = this.executors.get(kind);
    return executor !== undefined ? { ok: true, executor } : { ok: false, error: NOT_AVAILABLE[kind] };
  }
}
