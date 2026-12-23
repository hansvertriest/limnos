import { EXIT_OK, EXIT_USAGE } from '../support/command.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';

/** `limnos list`: runs, newest first. */
export class ListCommand implements Command {
  public readonly name = 'list';
  public readonly usage = 'list [--pipeline <name>] [--limit N] [--json]';
  public readonly summary = 'List runs, newest first';
  public readonly options = {
    pipeline: { type: 'string' },
    limit: { type: 'string' },
    json: { type: 'boolean' },
  } as const;

  public async execute(args: CommandArgs, { engine, formatter, out }: CommandContext): Promise<number> {
    const pipeline = args.values['pipeline'];
    const limitText = args.values['limit'];
    const limit = typeof limitText === 'string' ? Number(limitText) : undefined;
    if (args.positionals.length > 0 || (limit !== undefined && (!Number.isInteger(limit) || limit < 1))) {
      out(`usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const runs = await engine.listRuns({
      ...typeof pipeline === 'string' ? { pipeline } : {},
      ...limit !== undefined ? { limit } : {},
    });
    out(formatter.runList(runs));
    return EXIT_OK;
  }
}
