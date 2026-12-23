import { stepPathCodec } from '@limnos/engine';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, parsePairs } from '../cli-app.js';
import type { Command, CommandArgs, CommandContext } from '../cli-app.js';
import type { ProgressLevel } from '../progress-renderer.js';

/** `limnos rerun <run-id> --from <step>[:<slice>]`: a new run that reuses its parent up to the point. */
export class RerunCommand implements Command {
  public readonly name = 'rerun';
  public readonly usage = 'rerun <run-id> --from <step>[:<slice>] [--snapshot | --pipeline <path>] [--input k=v]... [--to <step>] [--quiet|--verbose]';
  public readonly summary = 'Rerun from a step or slice as a new run; exit 1 if it fails';
  public readonly options = {
    from: { type: 'string' },
    snapshot: { type: 'boolean' },
    pipeline: { type: 'string' },
    input: { type: 'string', multiple: true },
    to: { type: 'string' },
    quiet: { type: 'boolean', short: 'q' },
    verbose: { type: 'boolean', short: 'v' },
  } as const;

  public async execute(args: CommandArgs, { engine, formatter, progress, out }: CommandContext): Promise<number> {
    const [parent, ...extra] = args.positionals;
    const fromText = args.values['from'];
    const inputs = parsePairs(args.values['input'], 'input');
    const quiet = args.values['quiet'] === true;
    const verbose = args.values['verbose'] === true;
    const from = typeof fromText === 'string' ? stepPathCodec.parse(fromText) : undefined;
    const problem = typeof fromText !== 'string'
      ? '--from is required'
      : from !== undefined && !from.ok
        ? from.errors.map(e => e.message).join('; ')
        : !inputs.ok ? inputs.error : quiet && verbose ? '--quiet and --verbose exclude each other' : undefined;
    if (parent === undefined || extra.length > 0 || problem !== undefined || from === undefined || !from.ok || !inputs.ok) {
      out(`${problem !== undefined ? `limnos rerun: ${problem}\n` : ''}usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const pipeline = args.values['pipeline'];
    const to = args.values['to'];
    const started = await engine.rerun({
      parent,
      from: from.value,
      ...args.values['snapshot'] === true ? { snapshot: true } : {},
      ...typeof pipeline === 'string' ? { pipeline } : {},
      inputs: inputs.pairs,
      ...typeof to === 'string' ? { to } : {},
    });
    if (!started.ok) {
      out(formatter.requestErrors(`rerun of ${parent}`, started.errors));
      return EXIT_FAILED;
    }
    const level: ProgressLevel = quiet ? 'quiet' : verbose ? 'verbose' : 'default';
    const detach = progress.attach(started.handle, level);
    const run = await started.handle.done;
    detach();
    return run.status === 'succeeded' ? EXIT_OK : EXIT_FAILED;
  }
}
