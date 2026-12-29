import { EXIT_FAILED, EXIT_USAGE } from '../support/command.js';
import { followRun } from '../support/run-follower.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';
import type { ProgressLevel } from '../output/progress-renderer.js';

/** `limnos resume <run-id>`: continue a paused run in place and follow its progress like `run`. */
export class ResumeCommand implements Command {
  public readonly name = 'resume';
  public readonly usage = 'resume <run-id> [--quiet|--verbose]';
  public readonly summary = 'Continue a paused run with live progress; exit 1 if it fails';
  public readonly options = {
    quiet: { type: 'boolean', short: 'q' },
    verbose: { type: 'boolean', short: 'v' },
  } as const;

  public async execute(args: CommandArgs, context: CommandContext): Promise<number> {
    const { engine, out } = context;
    const [runId, ...extra] = args.positionals;
    const quiet = args.values['quiet'] === true;
    const verbose = args.values['verbose'] === true;
    if (runId === undefined || extra.length > 0 || (quiet && verbose)) {
      out(`${quiet && verbose ? 'limnos resume: --quiet and --verbose exclude each other\n' : ''}usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    // Read while the run is still paused: its record holds the step warnings from before the pause,
    // which the resumed handle doesn't replay.
    const prior = (await engine.getRun(runId))?.run.stepWarnings?.length ?? 0;
    const resumed = await engine.resumeRun(runId);
    if (!resumed.ok) {
      out(`limnos resume: ${resumed.errors.map(error => error.message).join('; ')}`);
      return EXIT_FAILED;
    }
    const level: ProgressLevel = quiet ? 'quiet' : verbose ? 'verbose' : 'default';
    return followRun(resumed.handle, level, context, prior);
  }
}
