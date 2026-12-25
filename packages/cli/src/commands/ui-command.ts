import type { EngineConfig } from '@limnos/engine';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../support/command.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';

/** The part of `@limnos/ui` the CLI uses; declared here so the CLI never imports the other client (r1). */
export interface UiModule {
  startUiServer(options: { readonly config: EngineConfig; readonly port?: number; readonly open?: boolean }): Promise<{ readonly url: string; close(): Promise<void> }>;
}

/** Loads `@limnos/ui` only when `limnos ui` runs; the specifier is a value so the CLI's build never resolves it. */
const UI_PACKAGE: string = '@limnos/ui';
const loadUi = async (): Promise<UiModule> => await import(UI_PACKAGE) as UiModule;

/** `limnos ui`: starts the local UI on 127.0.0.1 until Ctrl-C, which cancels the runs it started. */
export class UiCommand implements Command {
  public readonly name = 'ui';
  public readonly usage = 'ui [--port N] [--no-open]';
  public readonly summary = 'Start the local web UI (127.0.0.1) until Ctrl-C';
  public readonly options = {
    'port': { type: 'string' },
    'no-open': { type: 'boolean' },
  } as const;

  constructor(private readonly load: () => Promise<UiModule> = loadUi) {}

  public async execute(args: CommandArgs, { config, out, interrupts }: CommandContext): Promise<number> {
    const portText = args.values['port'];
    const port = typeof portText === 'string' ? Number(portText) : undefined;
    if (args.positionals.length > 0 || (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535))) {
      out(`usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    let ui: UiModule;
    try {
      ui = await this.load();
    } catch (error) {
      out(`limnos ui: the UI package is not available (${error instanceof Error ? error.message : String(error)}); run \`npm run build\``);
      return EXIT_FAILED;
    }
    const server = await ui.startUiServer({ config, ...port !== undefined ? { port } : {}, open: args.values['no-open'] !== true });
    out(`Limnos UI on ${server.url}  (Ctrl-C to stop; runs started from the UI are cancelled)`);
    await new Promise<void>(resolve => {
      const stop = interrupts(() => {
        stop();
        resolve();
      });
    });
    out('stopping the UI…');
    await server.close();
    return EXIT_OK;
  }
}
