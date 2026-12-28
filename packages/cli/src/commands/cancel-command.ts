import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../support/command.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';

/**
 * `limnos cancel <run-id>`: end a paused run as cancelled, from any terminal (its pending nodes
 * are skipped). A running run is cancelled where it runs: Ctrl-C, or the UI that started it.
 */
export class CancelCommand implements Command {
  public readonly name = 'cancel';
  public readonly usage = 'cancel <run-id>';
  public readonly summary = 'Cancel a paused run (a running one is cancelled with Ctrl-C where it runs)';
  public readonly options = {} as const;

  public async execute(args: CommandArgs, { engine, out }: CommandContext): Promise<number> {
    const [runId, ...extra] = args.positionals;
    if (runId === undefined || extra.length > 0) {
      out(`usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const result = await engine.cancelRun(runId);
    if (!result.ok) {
      out(`limnos cancel: ${result.errors.map(error => error.message).join('; ')}`);
      return EXIT_FAILED;
    }
    out(`run ${runId}: cancelled; its pending steps are skipped. \`limnos rerun ${runId} --from <step>\` still builds on what it made`);
    return EXIT_OK;
  }
}
