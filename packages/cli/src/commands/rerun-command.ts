import { stepPathCodec } from '@limnos/engine';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, parsePairs } from '../support/command.js';
import { followRun } from '../support/run-follower.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';
import type { ProgressLevel } from '../output/progress-renderer.js';

/**
 * `limnos rerun <run-id> --from <step>[:<slice>]`: a new run that reuses its parent up to the point.
 * `--context-text` and `--context-file` (repeatable) add extra context for the agent steps that run again.
 * `--pipeline-dir <dir>` takes the pipeline from a folder laid out like a run's snapshot (`pipeline.yaml` and its referenced files).
 * `--patch` reruns in patch mode: each node from the point starts from its parent result (it needs extra context).
 * `--pause-after <step>[:<slice>]` pauses the rerun once that node has finished (passed as written; the engine checks it).
 * `--dry-run` only shows what the rerun would do (engine.planRerun, rule r17) and starts nothing.
 */
export class RerunCommand implements Command {
  public readonly name = 'rerun';
  public readonly usage = 'rerun <run-id> --from <step>[:<slice>] [--snapshot | --pipeline <path> | --pipeline-dir <dir>] [--input k=v]... [--context-text <text>]... [--context-file <path>]... [--to <step>] [--pause-after <step>[:<slice>]] [--patch] [--dry-run [--json]] [--quiet|--verbose]';
  public readonly summary = 'Rerun from a step or slice as a new run; exit 1 if it fails';
  public readonly options = {
    from: { type: 'string' },
    snapshot: { type: 'boolean' },
    pipeline: { type: 'string' },
    'pipeline-dir': { type: 'string' },
    input: { type: 'string', multiple: true },
    'context-text': { type: 'string', multiple: true },
    'context-file': { type: 'string', multiple: true },
    to: { type: 'string' },
    'pause-after': { type: 'string' },
    patch: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    json: { type: 'boolean' },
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
        : !inputs.ok
          ? inputs.error
          : quiet && verbose
            ? '--quiet and --verbose exclude each other'
            : args.values['json'] === true && args.values['dry-run'] !== true ? '--json goes with --dry-run' : undefined;
    if (parent === undefined || extra.length > 0 || problem !== undefined || from === undefined || !from.ok || !inputs.ok) {
      out(`${problem !== undefined ? `limnos rerun: ${problem}\n` : ''}usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const pipeline = args.values['pipeline'];
    const pipelineDir = args.values['pipeline-dir'];
    const to = args.values['to'];
    const pauseAfter = args.values['pause-after'];
    const texts = strings(args.values['context-text']);
    const files = strings(args.values['context-file']);
    const request = {
      parent,
      from: from.value,
      ...args.values['snapshot'] === true ? { snapshot: true } : {},
      ...typeof pipeline === 'string' ? { pipeline } : {},
      ...typeof pipelineDir === 'string' ? { pipelineDir } : {},
      inputs: inputs.pairs,
      ...texts.length > 0 || files.length > 0 ? { extraContext: { texts, files } } : {},
      ...typeof to === 'string' ? { to } : {},
      ...typeof pauseAfter === 'string' ? { pauseAfter } : {},
      ...args.values['patch'] === true ? { mode: 'patch' as const } : {},
    };
    if (args.values['dry-run'] === true) {
      const planned = await engine.planRerun(request);
      out(planned.ok ? formatter.rerunPreview(planned.preview) : formatter.requestErrors(`rerun of ${parent}`, planned.errors));
      return planned.ok ? EXIT_OK : EXIT_FAILED;
    }
    const started = await engine.rerun(request);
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
