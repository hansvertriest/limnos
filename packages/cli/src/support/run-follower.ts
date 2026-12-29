/** @mechanic cli-command-support */
import type { RunHandle } from '@limnos/engine';
import type { ProgressLevel } from '../output/progress-renderer.js';
import { EXIT_FAILED, EXIT_INTERRUPTED, EXIT_OK } from './command.js';
import type { CommandContext } from './command.js';

/**
 * Follows a live run to its end: renders its progress and turns Ctrl-C into `handle.cancel()`, so
 * the engine stops the current step and writes the run as failed instead of the process dying
 * with the run still `running`. A second Ctrl-C forces the cancel (the current command is killed at
 * once instead of after its grace period); the run is still saved as failed. Returns the exit code:
 * a run that paused (`limnos pause` from elsewhere) exits 0. `priorStepWarnings` is the count of
 * step warnings a resumed run already recorded before its pause.
 */
export async function followRun(handle: RunHandle, level: ProgressLevel, { progress, out, interrupts }: CommandContext, priorStepWarnings = 0): Promise<number> {
  let cancelled = false;
  const stopListening = interrupts(() => {
    if (cancelled) {
      out('limnos: forcing: killing the current step now…');
      handle.cancel({ force: true });
      return;
    }
    out('limnos: cancelling: stopping the current step and saving the run as failed… (Ctrl-C again to force)');
    cancelled = true;
    handle.cancel();
  });
  const detach = progress.attach(handle, level, priorStepWarnings);
  try {
    const run = await handle.done;
    // A paused run is no failure: it waits for `limnos resume`.
    return run.status === 'succeeded' || run.status === 'paused' ? EXIT_OK : cancelled ? EXIT_INTERRUPTED : EXIT_FAILED;
  } finally {
    detach();
    stopListening();
  }
}
