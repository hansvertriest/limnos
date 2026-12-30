import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../support/command.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';
import { describeExit, loadNotch, prepareNotch } from './notch-module.js';
import type { NotchModule } from './notch-module.js';
import { loadUi } from './ui-command.js';
import type { UiModule } from './ui-command.js';

/**
 * `limnos notch`: the MacBook notch on its own. Starts the UI server (no browser) with the notch's
 * static folder, then the notch shell over it, until Ctrl-C or the shell exits; the shell stops
 * before the server.
 */
export class NotchCommand implements Command {
  public readonly name = 'notch';
  public readonly usage = 'notch [--port N]';
  public readonly summary = 'Show the forge over the MacBook notch (macOS) until Ctrl-C';
  public readonly options = {
    port: { type: 'string' },
  } as const;

  constructor(
    private readonly loadUiModule: () => Promise<UiModule> = loadUi,
    private readonly loadNotchModule: () => Promise<NotchModule> = loadNotch,
  ) {}

  public async execute(args: CommandArgs, { config, out, interrupts }: CommandContext): Promise<number> {
    const portText = args.values['port'];
    const port = typeof portText === 'string' ? Number(portText) : undefined;
    if (args.positionals.length > 0 || (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535))) {
      out(`usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const prepared = await prepareNotch(this.loadNotchModule);
    if (!prepared.ok) {
      out(`limnos notch: ${prepared.reason}`);
      return EXIT_USAGE;
    }
    let ui: UiModule;
    try {
      ui = await this.loadUiModule();
    } catch (error) {
      out(`limnos notch: the UI package is not available (${error instanceof Error ? error.message : String(error)}); run \`npm run build\``);
      return EXIT_FAILED;
    }
    const server = await ui.startUiServer({ config, ...port !== undefined ? { port } : {}, open: false, extraStaticDirs: [prepared.notch.staticDir] });
    const launch = prepared.notch.launchShell(server.url);
    if (!launch.ok) {
      out(`limnos notch: ${launch.reason}`);
      await server.close();
      return EXIT_USAGE;
    }
    out(`Limnos notch over ${server.url}  (Ctrl-C to stop; runs started from it are cancelled)`);
    const ended = await new Promise<'interrupt' | { readonly code: number | null; readonly signal: string | null }>(resolve => {
      const stop = interrupts(() => {
        stop();
        resolve('interrupt');
      });
      void launch.shell.exited.then(exit => {
        stop();
        resolve(exit);
      });
    });
    if (ended !== 'interrupt') {
      out(`the notch shell quit (${describeExit(ended)}); stopping the server…`);
    } else {
      out('stopping the notch…');
    }
    await launch.shell.stop();
    await server.close();
    return ended === 'interrupt' || ended.code === 0 ? EXIT_OK : EXIT_FAILED;
  }
}
