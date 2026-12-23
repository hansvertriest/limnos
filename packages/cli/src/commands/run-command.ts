import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, parsePairs } from '../cli-app.js';
import type { Command, CommandArgs, CommandContext } from '../cli-app.js';
import type { ProgressLevel } from '../progress-renderer.js';

/** `limnos run <pipeline>`: start a run and render its live progress. */
export class RunCommand implements Command {
  public readonly name = 'run';
  public readonly usage = 'run <pipeline> [--input k=v]... [--repo name=path]... [--to <step>] [--quiet|--verbose]';
  public readonly summary = 'Start a run with live progress; exit 1 if it fails';
  public readonly options = {
    input: { type: 'string', multiple: true },
    repo: { type: 'string', multiple: true },
    to: { type: 'string' },
    quiet: { type: 'boolean', short: 'q' },
    verbose: { type: 'boolean', short: 'v' },
  } as const;

  public async execute(args: CommandArgs, { engine, formatter, progress, out }: CommandContext): Promise<number> {
    const [path, ...extra] = args.positionals;
    const inputs = parsePairs(args.values['input'], 'input');
    const repos = parsePairs(args.values['repo'], 'repo');
    const quiet = args.values['quiet'] === true;
    const verbose = args.values['verbose'] === true;
    const problem = !inputs.ok ? inputs.error : !repos.ok ? repos.error : quiet && verbose ? '--quiet and --verbose exclude each other' : undefined;
    if (path === undefined || extra.length > 0 || problem !== undefined || !inputs.ok || !repos.ok) {
      out(`${problem !== undefined ? `limnos run: ${problem}\n` : ''}usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const to = args.values['to'];
    const started = await engine.startRun({
      pipeline: path,
      inputs: inputs.pairs,
      repos: repos.pairs,
      ...typeof to === 'string' ? { to } : {},
    });
    if (!started.ok) {
      out(formatter.requestErrors(path, started.errors));
      return EXIT_FAILED;
    }
    const level: ProgressLevel = quiet ? 'quiet' : verbose ? 'verbose' : 'default';
    const detach = progress.attach(started.handle, level);
    const run = await started.handle.done;
    detach();
    return run.status === 'succeeded' ? EXIT_OK : EXIT_FAILED;
  }
}
