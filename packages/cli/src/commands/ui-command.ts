import type { EngineConfig } from '@limnos/engine';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../support/command.js';
import type { Command, CommandArgs, CommandContext } from '../support/command.js';
import { describeExit, loadNotch, prepareNotch } from './notch-module.js';
import type { NotchModule, NotchShellHandle } from './notch-module.js';

/** The part of `@limnos/ui` the CLI uses; declared here so the CLI never imports the other client (r1). */
export interface UiModule {
  startUiServer(options: { readonly config: EngineConfig; readonly host?: string; readonly port?: number; readonly open?: boolean; readonly speech?: UiSpeech; readonly extraStaticDirs?: readonly string[] }): Promise<{ readonly url: string; readonly lanUrls?: readonly string[]; close(): Promise<void> }>;
}

/** The speech services the Review Buddy's voice uses; each optional. */
export interface UiSpeech {
  readonly whisperUrl?: string;
  readonly ttsUrl?: string;
  /** The TTS server's model and voice. */
  readonly ttsModel?: string;
  readonly ttsVoice?: string;
  /** `false` reads replies literally instead of as a short spoken rundown. */
  readonly rundown?: boolean;
  /** The Claude model that writes the spoken rundown; the UI's default (Haiku) when absent. */
  readonly rundownModel?: string;
}

/** The environment variables that set the speech services when the flags don't. */
export const WHISPER_URL_ENV = 'LIMNOS_WHISPER_URL';
export const TTS_URL_ENV = 'LIMNOS_TTS_URL';
export const TTS_MODEL_ENV = 'LIMNOS_TTS_MODEL';
export const TTS_VOICE_ENV = 'LIMNOS_TTS_VOICE';
export const RUNDOWN_MODEL_ENV = 'LIMNOS_RUNDOWN_MODEL';

/** Kokoro-FastAPI's model and one of the voices it ships. */
export const DEFAULT_TTS_MODEL = 'kokoro';
export const DEFAULT_TTS_VOICE = 'af_heart';

/** Loads `@limnos/ui` only when `limnos ui` runs; the specifier is a value so the CLI's build never resolves it. */
const UI_PACKAGE: string = '@limnos/ui';
export const loadUi = async (): Promise<UiModule> => await import(UI_PACKAGE) as UiModule;

/**
 * `limnos ui`: starts the local UI on 127.0.0.1 (or `--host`) until Ctrl-C, which cancels the runs
 * it started. `--notch` also shows the MacBook notch on the same server; it stops before the server.
 */
export class UiCommand implements Command {
  public readonly name = 'ui';
  public readonly usage = 'ui [--host <addr>] [--port N] [--no-open] [--whisper-url <url>] [--tts-url <url>] [--tts-model <model>] [--tts-voice <voice>] [--no-rundown] [--rundown-model <model>] [--notch]';
  public readonly summary = 'Start the web UI (127.0.0.1, or --host) until Ctrl-C';
  public readonly options = {
    'host': { type: 'string' },
    'port': { type: 'string' },
    'no-open': { type: 'boolean' },
    'whisper-url': { type: 'string' },
    'tts-url': { type: 'string' },
    'tts-model': { type: 'string' },
    'tts-voice': { type: 'string' },
    'no-rundown': { type: 'boolean' },
    'rundown-model': { type: 'string' },
    'notch': { type: 'boolean' },
  } as const;

  constructor(
    private readonly load: () => Promise<UiModule> = loadUi,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly loadNotchModule: () => Promise<NotchModule> = loadNotch,
  ) {}

  public async execute(args: CommandArgs, { config, out, interrupts }: CommandContext): Promise<number> {
    const portText = args.values['port'];
    const port = typeof portText === 'string' ? Number(portText) : undefined;
    const hostText = args.values['host'];
    const host = typeof hostText === 'string' ? hostText.trim() : undefined;
    if (args.positionals.length > 0 || host === '' || (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535))) {
      out(`usage: limnos ${this.usage}`);
      return EXIT_USAGE;
    }
    const whisperUrl = this.speechUrl(args.values['whisper-url'], WHISPER_URL_ENV);
    const ttsUrl = this.speechUrl(args.values['tts-url'], TTS_URL_ENV);
    if (whisperUrl === null || ttsUrl === null) {
      out(`limnos ui: ${whisperUrl === null ? '--whisper-url' : '--tts-url'} must be an http(s) URL`);
      return EXIT_USAGE;
    }
    const ttsModel = this.setting(args.values['tts-model'], TTS_MODEL_ENV) ?? DEFAULT_TTS_MODEL;
    const ttsVoice = this.setting(args.values['tts-voice'], TTS_VOICE_ENV) ?? DEFAULT_TTS_VOICE;
    const rundownOff = args.values['no-rundown'] === true;
    const rundownModel = this.setting(args.values['rundown-model'], RUNDOWN_MODEL_ENV);
    const speech: UiSpeech = {
      ...whisperUrl !== undefined ? { whisperUrl } : {},
      ...ttsUrl !== undefined ? { ttsUrl, ttsModel, ttsVoice } : {},
      ...rundownOff ? { rundown: false } : rundownModel !== undefined ? { rundownModel } : {},
    };
    let notch: NotchModule | undefined;
    if (args.values['notch'] === true) {
      const prepared = await prepareNotch(this.loadNotchModule);
      if (!prepared.ok) {
        out(`limnos ui --notch: ${prepared.reason}`);
        return EXIT_USAGE;
      }
      notch = prepared.notch;
    }
    let ui: UiModule;
    try {
      ui = await this.load();
    } catch (error) {
      out(`limnos ui: the UI package is not available (${error instanceof Error ? error.message : String(error)}); run \`npm run build\``);
      return EXIT_FAILED;
    }
    const server = await ui.startUiServer({ config, ...host !== undefined ? { host } : {}, ...port !== undefined ? { port } : {}, open: args.values['no-open'] !== true, ...Object.keys(speech).length > 0 ? { speech } : {}, ...notch !== undefined ? { extraStaticDirs: [notch.staticDir] } : {} });
    let shell: NotchShellHandle | undefined;
    let stopping = false;
    if (notch !== undefined) {
      const launch = notch.launchShell(server.url);
      if (!launch.ok) {
        out(`limnos ui --notch: ${launch.reason}`);
        await server.close();
        return EXIT_USAGE;
      }
      shell = launch.shell;
      void shell.exited.then(exit => {
        if (!stopping) {
          out(`the notch shell quit (${describeExit(exit)}); the UI keeps running`);
        }
      });
    }
    out(`Limnos UI on ${server.url}${shell !== undefined ? ', and over the notch' : ''}  (Ctrl-C to stop; runs started from the UI are cancelled)`);
    out(`  voice: speech to text ${whisperUrl ?? 'off'}, reading aloud ${ttsUrl !== undefined ? `${ttsUrl} (${ttsModel}, voice ${ttsVoice}), spoken rundown ${rundownOff ? 'off' : rundownModel ?? 'haiku'}` : 'off'}`);
    if (server.lanUrls !== undefined) {
      for (const lanUrl of server.lanUrls) {
        out(`  on the LAN: ${lanUrl}`);
      }
      out('warning: the UI is open to your network: anyone who can reach it can start paid agent runs.');
    }
    await new Promise<void>(resolve => {
      const stop = interrupts(() => {
        stop();
        resolve();
      });
    });
    out('stopping the UI…');
    stopping = true;
    await shell?.stop();
    await server.close();
    return EXIT_OK;
  }

  /** The flag, else the environment variable, trimmed; undefined when neither is set. */
  private setting(flag: unknown, envName: string): string | undefined {
    const text = (typeof flag === 'string' ? flag : this.env[envName])?.trim();
    return text === undefined || text === '' ? undefined : text;
  }

  /** The flag, else the environment variable; undefined when neither is set, null when it isn't an http(s) URL. */
  private speechUrl(flag: unknown, envName: string): string | undefined | null {
    const text = (typeof flag === 'string' ? flag : this.env[envName])?.trim();
    if (text === undefined || text === '') {
      return undefined;
    }
    try {
      const url = new URL(text);
      return url.protocol === 'http:' || url.protocol === 'https:' ? text : null;
    } catch {
      return null;
    }
  }
}
