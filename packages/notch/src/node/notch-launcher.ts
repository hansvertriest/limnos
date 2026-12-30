/**
 * @mechanic notch-launcher
 * @responsibility Be the notch package's Node entry: say which folder holds the notch page, and spawn the notch shell for a running UI server, tying its life to the caller.
 * @hides Where the package's static folder and the shell's build output (`macos/.build/release/limnos-notch`) lie, relative to the package; the darwin check; the `LIMNOS_NOTCH_SHELL` override of the binary; the "not built" message naming `npm run build:notch`; spawning with `--url <server>/notch.html`, detached into its own process group, and a held stdin pipe (the shell quits when it closes); stopping by closing stdin, then SIGTERM, then SIGKILL; noticing when the shell exits on its own. Spawn, file check, platform and env are injected so a fake spawn stands in for tests.
 * @interface `staticDir`; `shellProblem()` → why there is no notch here, or undefined; `launchShell(serverUrl)` → { ok, shell: { exited, stop() } } or { ok: false, reason }. `NotchLauncher` for injected collaborators.
 * @dependsOn notch-shell-protocol
 * @rejected Keeping it in the CLI: the CLI would have to know where another package puts its build output.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NOTCH_PAGE } from '../notch-shell-protocol.js';

/** The environment variable that points at another shell binary than the package's build. */
export const NOTCH_SHELL_ENV = 'LIMNOS_NOTCH_SHELL';
/** The command that builds the shell, named in the "not built" message. */
export const BUILD_COMMAND = 'npm run build:notch';

/** How a shell process ended: its exit code, or the signal that ended it. */
export interface NotchShellExit {
  readonly code: number | null;
  readonly signal: string | null;
}

/** A running shell. `exited` settles once it is gone, whoever ended it; `stop()` ends it and waits. */
export interface NotchShell {
  readonly exited: Promise<NotchShellExit>;
  stop(): Promise<void>;
}

export type NotchLaunch = { readonly ok: true; readonly shell: NotchShell } | { readonly ok: false; readonly reason: string };

/** The part of a child process the launcher uses (Adapter over `node:child_process`). */
export interface ShellProcess {
  readonly stdin: { end(): void } | null;
  kill(signal: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}

export type SpawnShell = (command: string, args: readonly string[]) => ShellProcess;

export interface NotchLauncherOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawn?: SpawnShell;
  readonly exists?: (path: string) => boolean;
  /** The package's root folder; the static folder and the shell build lie below it. */
  readonly packageRoot?: string;
  /** How long `stop()` waits after closing stdin, and after SIGTERM, before the next step. */
  readonly graceMs?: number;
}

/** This file lies in `src/node/` and, built, in `dist/node/`: the package root is two up either way. */
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Detached into its own process group, so a Ctrl-C in the terminal reaches only the CLI, which then
 * stops the shell in order; the held stdin still ties the shell's life to this process.
 */
const spawnWithPipe: SpawnShell = (command, args) =>
  nodeSpawn(command, [...args], { stdio: ['pipe', 'ignore', 'inherit'], detached: true });

export class NotchLauncher {
  public readonly staticDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly spawn: SpawnShell;
  private readonly exists: (path: string) => boolean;
  private readonly packageRoot: string;
  private readonly graceMs: number;

  constructor(options: NotchLauncherOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.spawn = options.spawn ?? spawnWithPipe;
    this.exists = options.exists ?? existsSync;
    this.packageRoot = options.packageRoot ?? PACKAGE_ROOT;
    this.graceMs = options.graceMs ?? 2000;
    this.staticDir = fileURLToPath(new URL('static', this.rootUrl()));
  }

  /** The shell binary: the env override, else the package's release build. */
  public get shellPath(): string {
    const override = this.env[NOTCH_SHELL_ENV]?.trim();
    return override !== undefined && override !== '' ? override : fileURLToPath(new URL('macos/.build/release/limnos-notch', this.rootUrl()));
  }

  /** Why no shell can be launched here, or undefined when one can. */
  public problem(): string | undefined {
    if (this.platform !== 'darwin') {
      return `the notch shell runs on macOS only (this is ${this.platform})`;
    }
    if (!this.exists(this.shellPath)) {
      return `the notch shell isn't built (no ${this.shellPath}); run \`${BUILD_COMMAND}\``;
    }
    return undefined;
  }

  /** Spawns the shell on the notch page of the UI server at `serverUrl`. */
  public launch(serverUrl: string): NotchLaunch {
    const problem = this.problem();
    if (problem !== undefined) {
      return { ok: false, reason: problem };
    }
    let pageUrl: string;
    try {
      pageUrl = new URL(NOTCH_PAGE, serverUrl).href;
    } catch {
      return { ok: false, reason: `not a server URL: ${serverUrl}` };
    }
    return { ok: true, shell: new RunningShell(this.spawn(this.shellPath, ['--url', pageUrl]), this.graceMs) };
  }

  private rootUrl(): URL {
    return pathToFileURL(this.packageRoot.endsWith('/') ? this.packageRoot : `${this.packageRoot}/`);
  }
}

/** One spawned shell: its exit as a promise, and the stdin → SIGTERM → SIGKILL stop. */
class RunningShell implements NotchShell {
  public readonly exited: Promise<NotchShellExit>;
  private done = false;

  constructor(private readonly child: ShellProcess, private readonly graceMs: number) {
    this.exited = new Promise(resolve => {
      const finish = (exit: NotchShellExit): void => {
        if (!this.done) {
          this.done = true;
          resolve(exit);
        }
      };
      child.once('exit', (code, signal) => finish({ code, signal }));
      // A spawn that fails (ENOENT, EACCES) never exits: count it as a failed exit.
      child.once('error', () => finish({ code: 127, signal: null }));
    });
  }

  public async stop(): Promise<void> {
    if (this.done) {
      return;
    }
    this.child.stdin?.end();
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (await this.exitsWithin(this.graceMs)) {
        return;
      }
      this.child.kill(signal);
    }
    await this.exited;
  }

  private async exitsWithin(ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), ms);
    });
    const result = await Promise.race([this.exited.then(() => true as const), timeout]);
    clearTimeout(timer);
    return result;
  }
}

const defaultLauncher = new NotchLauncher();

/** The folder that holds `notch.html` and its bundle, for `startUiServer({ extraStaticDirs })`. */
export const staticDir: string = defaultLauncher.staticDir;

/** Why no notch shell can be launched on this machine, or undefined when one can. */
export function shellProblem(): string | undefined {
  return defaultLauncher.problem();
}

/** Spawns the notch shell on the notch page of the UI server at `serverUrl` (its root URL). */
export function launchShell(serverUrl: string): NotchLaunch {
  return defaultLauncher.launch(serverUrl);
}
