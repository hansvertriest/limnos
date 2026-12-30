import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { NOTCH_SHELL_ENV, NotchLauncher, staticDir } from './notch-launcher.js';
import type { NotchLauncherOptions, ShellProcess } from './notch-launcher.js';

/** A child process that records what was done to it and exits when told to. */
class FakeShell extends EventEmitter implements ShellProcess {
  public stdinClosed = false;
  public readonly signals: string[] = [];
  public readonly stdin = { end: (): void => {
    this.stdinClosed = true;
    if (this.quitsOnStdinClose) {
      this.exit(0, null);
    }
  } };

  constructor(private readonly quitsOnStdinClose: boolean, private readonly ignores: readonly string[] = []) {
    super();
  }

  public kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (!this.ignores.includes(signal)) {
      this.exit(null, signal);
    }
    return true;
  }

  public exit(code: number | null, signal: string | null): void {
    setImmediate(() => this.emit('exit', code, signal));
  }
}

function launcher(child: FakeShell, options: NotchLauncherOptions = {}) {
  const spawned: { command: string; args: readonly string[] }[] = [];
  const instance = new NotchLauncher({
    platform: 'darwin',
    env: {},
    exists: () => true,
    packageRoot: '/pkg/notch',
    graceMs: 5,
    spawn: (command, args) => {
      spawned.push({ command, args });
      return child;
    },
    ...options,
  });
  return { instance, spawned };
}

describe('notch-launcher', () => {
  it('names the package\'s static folder, next to its own source', () => {
    expect(staticDir.endsWith('/notch/static')).toBe(true);
    expect(new NotchLauncher({ packageRoot: '/pkg/notch' }).staticDir).toBe('/pkg/notch/static');
  });

  it('spawns the package\'s release build with the notch page of the server', () => {
    const { instance, spawned } = launcher(new FakeShell(true));
    const launch = instance.launch('http://127.0.0.1:4318/');
    expect(launch.ok).toBe(true);
    expect(spawned).toEqual([{ command: '/pkg/notch/macos/.build/release/limnos-notch', args: ['--url', 'http://127.0.0.1:4318/notch.html'] }]);
  });

  it('takes the binary from the environment when it is set', () => {
    const { instance, spawned } = launcher(new FakeShell(true), { env: { [NOTCH_SHELL_ENV]: '/opt/limnos-notch' } });
    instance.launch('http://127.0.0.1:4317/');
    expect(spawned[0]?.command).toBe('/opt/limnos-notch');
  });

  it('refuses on anything but macOS, without spawning', () => {
    const { instance, spawned } = launcher(new FakeShell(true), { platform: 'linux' });
    expect(instance.problem()).toContain('macOS only (this is linux)');
    expect(instance.launch('http://127.0.0.1:4317/')).toEqual({ ok: false, reason: instance.problem() });
    expect(spawned).toEqual([]);
  });

  it('says the shell isn\'t built and names the build command', () => {
    const { instance, spawned } = launcher(new FakeShell(true), { exists: () => false });
    const launch = instance.launch('http://127.0.0.1:4317/');
    expect(launch.ok).toBe(false);
    expect(!launch.ok && launch.reason).toContain('isn\'t built (no /pkg/notch/macos/.build/release/limnos-notch); run `npm run build:notch`');
    expect(spawned).toEqual([]);
  });

  it('stops the shell by closing its stdin', async () => {
    const child = new FakeShell(true);
    const launch = launcher(child).instance.launch('http://127.0.0.1:4317/');
    if (!launch.ok) {
      throw new Error(launch.reason);
    }
    await launch.shell.stop();
    expect(child.stdinClosed).toBe(true);
    expect(child.signals).toEqual([]);
    expect(await launch.shell.exited).toEqual({ code: 0, signal: null });
  });

  it('kills a shell that ignores its stdin closing, SIGKILL after an ignored SIGTERM', async () => {
    const child = new FakeShell(false, ['SIGTERM']);
    const launch = launcher(child).instance.launch('http://127.0.0.1:4317/');
    if (!launch.ok) {
      throw new Error(launch.reason);
    }
    await launch.shell.stop();
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(await launch.shell.exited).toEqual({ code: null, signal: 'SIGKILL' });
  });

  it('notices a shell that exits on its own, and a stop after it does nothing', async () => {
    const child = new FakeShell(true);
    const launch = launcher(child).instance.launch('http://127.0.0.1:4317/');
    if (!launch.ok) {
      throw new Error(launch.reason);
    }
    child.exit(3, null);
    expect(await launch.shell.exited).toEqual({ code: 3, signal: null });
    await launch.shell.stop();
    expect(child.stdinClosed).toBe(false);
  });

  it('counts a spawn that fails as an exit', async () => {
    const child = new FakeShell(true);
    const launch = launcher(child).instance.launch('http://127.0.0.1:4317/');
    if (!launch.ok) {
      throw new Error(launch.reason);
    }
    child.emit('error', new Error('EACCES'));
    expect(await launch.shell.exited).toEqual({ code: 127, signal: null });
  });
});
