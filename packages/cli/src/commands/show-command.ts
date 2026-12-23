import { stepPathCodec } from '@limnos/engine';
import type { StepPath } from '@limnos/engine';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../cli-app.js';
import type { Command, CommandArgs, CommandContext } from '../cli-app.js';

/** `limnos show <run-id>`: the run's node tree and branches, or one step's outputs or transcript. */
export class ShowCommand implements Command {
  public readonly name = 'show';
  public readonly usage = 'show <run-id> [--step <id>[:<slice>]] [--repo <name>] [--transcript] [--json]';
  public readonly summary = 'Show a run, or one step\'s outputs or transcript';
  public readonly options = {
    step: { type: 'string' },
    repo: { type: 'string' },
    transcript: { type: 'boolean' },
    json: { type: 'boolean' },
  } as const;

  public async execute(args: CommandArgs, context: CommandContext): Promise<number> {
    const { engine, formatter, out } = context;
    const [runId, ...extra] = args.positionals;
    const stepText = args.values['step'];
    const transcript = args.values['transcript'] === true;
    if (runId === undefined || extra.length > 0 || (transcript && typeof stepText !== 'string')) {
      out(`usage: limnos ${this.usage}${transcript ? '\n--transcript needs --step' : ''}`);
      return EXIT_USAGE;
    }
    if (typeof stepText === 'string') {
      const parsed = stepPathCodec.parse(stepText);
      if (!parsed.ok) {
        out(`limnos show: ${parsed.errors.map(e => e.message).join('; ')}`);
        return EXIT_USAGE;
      }
      return this.showStep(runId, parsed.value, transcript, context);
    }
    const details = await engine.getRun(runId);
    if (details === undefined) {
      out(`limnos show: no run \`${runId}\``);
      return EXIT_FAILED;
    }
    const repo = args.values['repo'];
    out(formatter.run(details, await engine.getRefs(runId), typeof repo === 'string' ? repo : undefined));
    return EXIT_OK;
  }

  private async showStep(runId: string, path: StepPath, transcript: boolean, { engine, formatter, out }: CommandContext): Promise<number> {
    const step = await engine.getStep(runId, path);
    if (step === undefined) {
      out(`limnos show: run \`${runId}\` has no step \`${stepPathCodec.format(path, 'user')}\``);
      return EXIT_FAILED;
    }
    if (transcript) {
      out(formatter.transcript(step, await engine.readTranscript(runId, path) ?? []));
      return EXIT_OK;
    }
    const outputs = [];
    for (const [name, file] of Object.entries(step.outputs)) {
      outputs.push({ name, path: file, content: await engine.readOutput(runId, path, name) });
    }
    out(formatter.step(step, outputs));
    return EXIT_OK;
  }
}
