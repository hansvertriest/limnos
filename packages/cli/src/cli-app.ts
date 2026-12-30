/**
 * @mechanic cli-app
 * @responsibility Turn argv into one command object, run it against the engine and return its exit code.
 * @hides Command pattern with a registry. Hides the argument parser, `name=value` pairs for --input/--repo/--base (split at the first `=`: repo names are kebab-case, so a ref may itself contain `=`), `--from` parsing through step-path-codec, building the engine with config (runs folder = ./runs, project root = cwd) and mapping results and errors to exit codes; the command contract and following a live run (progress, Ctrl-C cancels it through the run handle) live in `support/` (cli-command-support). The commands validate, run, rerun, pause (`--cancel` withdraws the request), resume (follows like run), cancel (a paused run), list and show are its implementations, one engine call each; `ui` (`limnos ui [--port] [--no-open]`) loads the ui package lazily and hands it the same engine config, and the CLI knows nothing else of the UI. `notch` (`limnos notch [--port]`) and `ui --notch` load @limnos/notch the same lazy way, as a second optional peer through the NotchModule interface the CLI declares (`staticDir`, `shellProblem`, `launchShell`): they start the UI server with `extraStaticDirs: [staticDir]` (`notch` with `open: false`), launch the shell, and stop the shell before the server; `notch` ends when the shell quits, `ui --notch` keeps the UI. A missing @limnos/notch or a Mac-less machine is one line and a usage exit, before any server starts. On run and rerun: `--pause-after <step[:slice]>`, passed to the engine as written (the engine checks it). On run only: `--base <repo>=<ref>` (repeatable, one per git input, next to `--repo <repo>=<path>`), passed to the engine as written (the engine checks name and ref); a repeated name is a usage error. On rerun: `--patch` (mode patch), `--context-text <text>` and `--context-file <path>` (repeatable) for the extra context, and `--dry-run` (with `--json`) that calls engine.planRerun instead of engine.rerun and prints the preview; rerun has no `--base` (the parser rejects it as an unknown option).
 * @interface main(argv) → exit code. Command { name, options, execute(args, { engine, formatter, progress }) → exit code }.
 * @dependsOn engine-api, cli-command-support, step-path-codec, output-formatter, progress-renderer, run-request, validation-error, notch-launcher
 * @rejected One big switch on the command name: options, help and behaviour of all five commands in one function.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createEngine } from '@limnos/engine';
import type { Engine, EngineConfig } from '@limnos/engine';
import { JsonFormatter, TextFormatter } from './output/output-formatter.js';
import { ProgressRenderer } from './output/progress-renderer.js';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, processInterrupts } from './support/command.js';
import type { Command, CommandArgs, CommandContext, InterruptSource } from './support/command.js';

/** Where the CLI runs and writes; injected so tests can use fakes. */
export interface CliEnvironment {
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** Whether output goes to a terminal (enables colours). */
  readonly isTTY?: boolean;
  readonly createEngine?: (config: EngineConfig) => Engine;
  /** Where Ctrl-C comes from; defaults to the process's SIGINT and SIGTERM. */
  readonly interrupts?: InterruptSource;
}

export class CliApp {
  private readonly commands = new Map<string, Command>();

  constructor(commands: readonly Command[], private readonly environment: CliEnvironment) {
    for (const command of commands) {
      this.commands.set(command.name, command);
    }
  }

  public async main(argv: readonly string[]): Promise<number> {
    const [name, ...rest] = argv;
    if (name === undefined || name === '--help' || name === '-h' || name === 'help') {
      this.environment.out(this.help());
      return name === undefined ? EXIT_USAGE : EXIT_OK;
    }
    const command = this.commands.get(name);
    if (command === undefined) {
      this.environment.err(`limnos: unknown command \`${name}\`\n\n${this.help()}`);
      return EXIT_USAGE;
    }
    let args: CommandArgs;
    try {
      args = parseArgs({ args: [...rest], options: command.options, allowPositionals: true, strict: true });
    } catch (error) {
      this.environment.err(`limnos ${name}: ${error instanceof Error ? error.message : String(error)}\nusage: ${command.usage}`);
      return EXIT_USAGE;
    }
    try {
      return await command.execute(args, this.context(args));
    } catch (error) {
      // An unexpected failure is one line on stderr, never a stack trace.
      this.environment.err(`limnos ${name}: ${error instanceof Error ? error.message : String(error)}`);
      return EXIT_FAILED;
    }
  }

  private context(args: CommandArgs): CommandContext {
    const { cwd, out } = this.environment;
    const config: EngineConfig = { projectRoot: cwd, runsDir: resolve(cwd, 'runs') };
    const engine = (this.environment.createEngine ?? createEngine)(config);
    const formatter = args.values['json'] === true ? new JsonFormatter() : new TextFormatter(cwd);
    const interrupts = this.environment.interrupts ?? processInterrupts;
    return { engine, config, formatter, progress: new ProgressRenderer(out, this.environment.isTTY === true), out, interrupts };
  }

  private help(): string {
    const lines = ['usage: limnos <command> [options]', '', 'commands:'];
    for (const command of this.commands.values()) {
      lines.push(`  ${command.usage.padEnd(34)} ${command.summary}`);
    }
    return lines.join('\n');
  }
}
