import { EXIT_FAILED, EXIT_USAGE, parsePairs } from '../support/command.js';
import { followRun } from '../support/run-follower.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';
import type { ProgressLevel } from '../output/progress-renderer.js';

/** `limnos run <pipeline>`: start a run and render its live progress. */
export class RunCommand implements Command {
  public readonly name = 'run';
  public readonly usage = 'run <pipeline> [--input k=v]... [--repo name=path]... [--base repo=ref]... [--to <step>] [--pause-after <step>[:<slice>]] [--quiet|--verbose]';
  public readonly summary = 'Start a run with live progress; exit 1 if it fails';
  public readonly options = {
    input: { type: 'string', multiple: true },
    repo: { type: 'string', multiple: true },
    base: { type: 'string', multiple: true },
    to: { type: 'string' },
    'pause-after': { type: 'string' },
    quiet: { type: 'boolean', short: 'q' },
    verbose: { type: 'boolean', short: 'v' },
  } as const;

  public async execute(args: CommandArgs, context: CommandContext): Promise<number> {
    const { engine, formatter, out } = context;
    const [path, ...extra] = args.positionals;
    const inputs = parsePairs(args.values['input'], 'input');
    const repos = parsePairs(args.values['repo'], 'repo');
    // Split at the first `=` (a ref may contain one) and passed as written: the engine checks name and ref.
    const bases = parsePairs(args.values['base'], 'base', { unique: true });
    const quiet = args.values['quiet'] === true;
    const verbose = args.values['verbose'] === true;
    const problem = !inputs.ok ? inputs.error : !repos.ok ? repos.error : !bases.ok ? bases.error : quiet && verbose ? '--quiet and --verbose exclude each other' : undefined;
    if (path === undefined || extra.length > 0 || problem !== undefined || !inputs.ok || !repos.ok || !bases.ok) {
      out(`${problem !== undefined ? `limnos run: ${problem}\n` : ''}usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const to = args.values['to'];
    const pauseAfter = args.values['pause-after'];
    const started = await engine.startRun({
      pipeline: path,
      inputs: inputs.pairs,
      repos: repos.pairs,
      ...Object.keys(bases.pairs).length > 0 ? { bases: bases.pairs } : {},
      ...typeof to === 'string' ? { to } : {},
      // Passed as written: the engine checks it.
      ...typeof pauseAfter === 'string' ? { pauseAfter } : {},
    });
    if (!started.ok) {
      out(formatter.requestErrors(path, started.errors));
      return EXIT_FAILED;
    }
    const level: ProgressLevel = quiet ? 'quiet' : verbose ? 'verbose' : 'default';
    return followRun(started.handle, level, context);
  }
}
