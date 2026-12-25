import { stepPathCodec } from '@limnos/engine';
import { EXIT_FAILED, EXIT_USAGE, parsePairs } from '../support/command.js';
import { followRun } from '../support/run-follower.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';
import type { ProgressLevel } from '../output/progress-renderer.js';

/**
 * `limnos rerun <run-id> --from <step>[:<slice>]`: a new run that reuses its parent up to the point.
 * `--context-text` and `--context-file` (repeatable) add extra context for the agent steps that run again.
 */
export class RerunCommand implements Command {
  public readonly name = 'rerun';
  public readonly usage = 'rerun <run-id> --from <step>[:<slice>] [--snapshot | --pipeline <path>] [--input k=v]... [--context-text <text>]... [--context-file <path>]... [--to <step>] [--quiet|--verbose]';
  public readonly summary = 'Rerun from a step or slice as a new run; exit 1 if it fails';
  public readonly options = {
    from: { type: 'string' },
    snapshot: { type: 'boolean' },
    pipeline: { type: 'string' },
    input: { type: 'string', multiple: true },
    'context-text': { type: 'string', multiple: true },
    'context-file': { type: 'string', multiple: true },
    to: { type: 'string' },
    quiet: { type: 'boolean', short: 'q' },
    verbose: { type: 'boolean', short: 'v' },
  } as const;

  public async execute(args: CommandArgs, context: CommandContext): Promise<number> {
    const { engine, formatter, out } = context;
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
    const texts = strings(args.values['context-text']);
    const files = strings(args.values['context-file']);
    const started = await engine.rerun({
      parent,
      from: from.value,
      ...args.values['snapshot'] === true ? { snapshot: true } : {},
      ...typeof pipeline === 'string' ? { pipeline } : {},
      inputs: inputs.pairs,
      ...texts.length > 0 || files.length > 0 ? { extraContext: { texts, files } } : {},
      ...typeof to === 'string' ? { to } : {},
    });
    if (!started.ok) {
      out(formatter.requestErrors(`rerun of ${parent}`, started.errors));
      return EXIT_FAILED;
    }
    const level: ProgressLevel = quiet ? 'quiet' : verbose ? 'verbose' : 'default';
    return followRun(started.handle, level, context);
  }
}

/** A repeatable string option's values. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}
