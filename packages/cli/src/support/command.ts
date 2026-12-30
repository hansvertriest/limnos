/**
 * @mechanic cli-command-support
 * @responsibility Give the CLI commands what they share without importing the app that registers them.
 * @hides The command contract (Command, CommandArgs, CommandContext), the exit codes, the process's Ctrl-C source, following a live run to its exit code and parsing `name=value` options.
 * @interface Command, CommandArgs, CommandContext, EXIT_* codes, followRun(handle, level, context) → exit code, parsePairs(values, option).
 * @dependsOn engine-api, output-formatter, progress-renderer
 * @rejected The commands importing these helpers from cli-app: cli-app ⇄ commands became a module cycle.
 */
import type { ParseArgsConfig } from 'node:util';
import type { Engine, EngineConfig } from '@limnos/engine';
import type { OutputFormatter } from '../output/output-formatter.js';
import type { ProgressRenderer } from '../output/progress-renderer.js';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
/** A run stopped with Ctrl-C (128 + SIGINT, as shells report it). */
export const EXIT_INTERRUPTED = 130;

/** Registers a listener for Ctrl-C (SIGINT) and returns a function that removes it. */
export type InterruptSource = (listener: () => void) => () => void;

export const processInterrupts: InterruptSource = listener => {
  process.on('SIGINT', listener);
  process.on('SIGTERM', listener);
  return () => {
    process.off('SIGINT', listener);
    process.off('SIGTERM', listener);
  };
};

export type CommandOptions = NonNullable<ParseArgsConfig['options']>;

/** What a command gets to work with. */
export interface CommandContext {
  readonly engine: Engine;
  /** The config `engine` was built with, for a command that hands it on (`ui`). */
  readonly config: EngineConfig;
  readonly formatter: OutputFormatter;
  readonly progress: ProgressRenderer;
  readonly out: (text: string) => void;
  readonly interrupts: InterruptSource;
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

/** Parses repeated `name=value` options (`--input`, `--repo`) into a record, or returns the bad one. */
export function parsePairs(values: unknown, option: string, { unique = false }: { readonly unique?: boolean } = {}): { ok: true; pairs: Record<string, string> } | { ok: false; error: string } {
  const pairs: Record<string, string> = {};
  const list = Array.isArray(values) ? values : values === undefined ? [] : [values];
  for (const value of list) {
    const text = String(value);
    const at = text.indexOf('=');
    if (at < 1) {
      return { ok: false, error: `--${option} takes name=value, got \`${text}\`` };
    }
    const name = text.slice(0, at);
    if (unique && Object.hasOwn(pairs, name)) {
      return { ok: false, error: `--${option} names \`${name}\` twice` };
    }
    pairs[name] = text.slice(at + 1);
  }
  return { ok: true, pairs };
}
