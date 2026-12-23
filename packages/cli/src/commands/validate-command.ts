import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../support/command.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';

/** `limnos validate <pipeline> [--json]`: schema and reference checks, no execution. */
export class ValidateCommand implements Command {
  public readonly name = 'validate';
  public readonly usage = 'validate <pipeline> [--json]';
  public readonly summary = 'Check a pipeline file; exit 1 on errors';
  public readonly options = { json: { type: 'boolean' } } as const;

  public async execute(args: CommandArgs, { engine, formatter, out }: CommandContext): Promise<number> {
    const [path, ...extra] = args.positionals;
    if (path === undefined || extra.length > 0) {
      out(`usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const result = await engine.loadPipeline(path);
    out(formatter.validation(path, result));
    return result.ok ? EXIT_OK : EXIT_FAILED;
  }
}
