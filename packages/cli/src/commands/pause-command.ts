import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../support/command.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';

/**
 * `limnos pause <run-id>`: ask a running run to pause after its current step, wherever it runs
 * (this terminal, another one, the UI); `--cancel` withdraws the request.
 */
export class PauseCommand implements Command {
  public readonly name = 'pause';
  public readonly usage = 'pause <run-id> [--cancel]';
  public readonly summary = 'Pause a running run after its current step (--cancel withdraws)';
  public readonly options = {
    cancel: { type: 'boolean' },
  } as const;

  public async execute(args: CommandArgs, { engine, out }: CommandContext): Promise<number> {
    const [runId, ...extra] = args.positionals;
    if (runId === undefined || extra.length > 0) {
      out(`usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const withdraw = args.values['cancel'] === true;
    const result = withdraw ? await engine.cancelPause(runId) : await engine.pauseRun(runId);
    if (!result.ok) {
      out(`limnos pause: ${result.errors.map(error => error.message).join('; ')}`);
      return EXIT_FAILED;
    }
    out(withdraw
      ? `run ${runId}: pause request withdrawn; the run goes on`
      : `run ${runId}: pausing after the current step; \`limnos show ${runId}\` shows when it paused, \`limnos resume ${runId}\` continues it`);
    return EXIT_OK;
  }
}
