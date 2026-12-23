/**
 * @mechanic cli-app
 * @responsibility Turn argv into one command object, run it against the engine and return its exit code.
 * @hides Command pattern with a registry. Hides the argument parser, `name=value` pairs for --input/--repo, `--from` parsing through step-path-codec, building the engine with config (runs folder = ./runs, project root = cwd), and mapping results and errors to exit codes. The commands validate, run, rerun, list and show are its implementations, one engine call each.
 * @interface main(argv) → exit code. Command { name, options, execute(args, { engine, formatter, progress }) → exit code }.
 * @dependsOn engine-api, step-path-codec, output-formatter, progress-renderer, run-request, validation-error
 * @rejected One big switch on the command name: options, help and behaviour of all five commands in one function.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { createEngine } from '@limnos/engine';
import type { Engine, EngineConfig } from '@limnos/engine';
import { JsonFormatter, TextFormatter } from './output-formatter.js';
import type { OutputFormatter } from './output-formatter.js';
import { ProgressRenderer } from './progress-renderer.js';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export type CommandOptions = NonNullable<ParseArgsConfig['options']>;

/** What a command gets to work with. */
export interface CommandContext {
  readonly engine: Engine;
  readonly formatter: OutputFormatter;
  readonly progress: ProgressRenderer;
  readonly out: (text: string) => void;
}

/** The parsed arguments of one command. */
export interface CommandArgs {
  readonly positionals: readonly string[];
  readonly values: Readonly<Record<string, string | boolean | (string | boolean)[] | undefined>>;
}

/** One CLI command: one engine call plus rendering (rule r11). */
export interface Command {
  readonly name: string;
  readonly usage: string;
  readonly summary: string;
  readonly options: CommandOptions;
  execute(args: CommandArgs, context: CommandContext): Promise<number>;
}

/** Where the CLI runs and writes; injected so tests can use fakes. */
export interface CliEnvironment {
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** Whether output goes to a terminal (enables colours). */
  readonly isTTY?: boolean;
  readonly createEngine?: (config: EngineConfig) => Engine;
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
    return command.execute(args, this.context(args));
  }

  private context(args: CommandArgs): CommandContext {
    const { cwd, out } = this.environment;
    const config: EngineConfig = { projectRoot: cwd, runsDir: resolve(cwd, 'runs') };
    const engine = (this.environment.createEngine ?? createEngine)(config);
    const formatter = args.values['json'] === true ? new JsonFormatter() : new TextFormatter(cwd);
    return { engine, formatter, progress: new ProgressRenderer(out, this.environment.isTTY === true), out };
  }

  private help(): string {
    const lines = ['usage: limnos <command> [options]', '', 'commands:'];
    for (const command of this.commands.values()) {
      lines.push(`  ${command.usage.padEnd(34)} ${command.summary}`);
    }
    return lines.join('\n');
  }
}

/** Parses repeated `name=value` options (`--input`, `--repo`) into a record, or returns the bad one. */
export function parsePairs(values: unknown, option: string): { ok: true; pairs: Record<string, string> } | { ok: false; error: string } {
  const pairs: Record<string, string> = {};
  const list = Array.isArray(values) ? values : values === undefined ? [] : [values];
  for (const value of list) {
    const text = String(value);
    const at = text.indexOf('=');
    if (at < 1) {
      return { ok: false, error: `--${option} takes name=value, got \`${text}\`` };
    }
    pairs[text.slice(0, at)] = text.slice(at + 1);
  }
  return { ok: true, pairs };
}
