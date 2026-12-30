import { describe, expect, it } from 'vitest';
import { CliApp } from '../cli-app.js';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../support/command.js';
import { NotchCommand } from './notch-command.js';
import type { NotchModule } from './notch-module.js';
import { UiCommand } from './ui-command.js';
import type { UiModule } from './ui-command.js';

type Exit = { code: number | null; signal: string | null };

/** A fake UI server and notch shell that write what happens to them, in order, to one log. */
function fakes({ problem, launchFails }: { problem?: string; launchFails?: string } = {}) {
  const log: string[] = [];
  const serverCalls: Parameters<UiModule['startUiServer']>[0][] = [];
  let exitShell: (exit: Exit) => void = () => undefined;
  const ui: UiModule = {
    startUiServer: options => {
      serverCalls.push(options);
      log.push('server started');
      return Promise.resolve({ url: 'http://127.0.0.1:4400/', close: () => {
        log.push('server closed');
        return Promise.resolve();
      } });
    },
  };
  const notch: NotchModule = {
    staticDir: '/pkg/notch/static',
    shellProblem: () => problem,
    launchShell: url => {
      log.push(`shell launched on ${url}`);
      if (launchFails !== undefined) {
        return { ok: false, reason: launchFails };
      }
      const exited = new Promise<Exit>(resolve => {
        exitShell = resolve;
      });
      return { ok: true, shell: { exited, stop: () => {
        log.push('shell stopped');
        exitShell({ code: 0, signal: null });
        return Promise.resolve();
      } } };
    },
  };
  return { ui, notch, log, serverCalls, exitShell: (exit: Exit) => exitShell(exit) };
}

function setup(command: NotchCommand | UiCommand) {
  let out = '';
  let interrupt: (() => void) | undefined;
  const app = new CliApp([command], {
    cwd: '/project',
    out: text => (out += `${text}\n`),
    err: text => (out += `${text}\n`),
    interrupts: listener => {
      interrupt = listener;
      return () => {
        interrupt = undefined;
      };
    },
  });
  return { app, output: () => out, interrupt: () => interrupt?.() };
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 10));

describe('limnos notch', () => {
  it('starts the server without a browser and with the notch folder, launches the shell, and stops the shell before the server on Ctrl-C', async () => {
    const f = fakes();
    const { app, output, interrupt } = setup(new NotchCommand(() => Promise.resolve(f.ui), () => Promise.resolve(f.notch)));
    const running = app.main(['notch', '--port', '4400']);
    await tick();
    expect(output()).toContain('Limnos notch over http://127.0.0.1:4400/');
    interrupt();
    expect(await running).toBe(EXIT_OK);
    expect(f.serverCalls).toEqual([{ config: { projectRoot: '/project', runsDir: '/project/runs' }, port: 4400, open: false, extraStaticDirs: ['/pkg/notch/static'] }]);
    expect(f.log).toEqual(['server started', 'shell launched on http://127.0.0.1:4400/', 'shell stopped', 'server closed']);
  });

  it('stops the server when the shell quits on its own, failing when it failed', async () => {
    const f = fakes();
    const { app, output } = setup(new NotchCommand(() => Promise.resolve(f.ui), () => Promise.resolve(f.notch)));
    const running = app.main(['notch']);
    await tick();
    f.exitShell({ code: 3, signal: null });
    expect(await running).toBe(EXIT_FAILED);
    expect(output()).toContain('the notch shell quit (exit 3)');
    expect(f.log.at(-1)).toBe('server closed');
  });

  it('fails cleanly, before any server, when the notch package is missing or the Mac can\'t show it', async () => {
    const missing = fakes();
    const noPackage = setup(new NotchCommand(() => Promise.resolve(missing.ui), () => Promise.reject(new Error('Cannot find package \'@limnos/notch\''))));
    expect(await noPackage.app.main(['notch'])).toBe(EXIT_USAGE);
    expect(noPackage.output()).toContain('the notch package (@limnos/notch) is not available');
    expect(missing.log).toEqual([]);

    const linux = fakes({ problem: 'the notch shell runs on macOS only (this is linux)' });
    const notMac = setup(new NotchCommand(() => Promise.resolve(linux.ui), () => Promise.resolve(linux.notch)));
    expect(await notMac.app.main(['notch'])).toBe(EXIT_USAGE);
    expect(notMac.output()).toContain('limnos notch: the notch shell runs on macOS only (this is linux)');
    expect(linux.log).toEqual([]);
  });

  it('closes the server when the shell can\'t be launched, and rejects a bad port', async () => {
    const f = fakes({ launchFails: 'the notch shell isn\'t built; run `npm run build:notch`' });
    const { app, output } = setup(new NotchCommand(() => Promise.resolve(f.ui), () => Promise.resolve(f.notch)));
    expect(await app.main(['notch'])).toBe(EXIT_USAGE);
    expect(output()).toContain('run `npm run build:notch`');
    expect(f.log).toEqual(['server started', 'shell launched on http://127.0.0.1:4400/', 'server closed']);
    expect(await setup(new NotchCommand(() => Promise.resolve(f.ui), () => Promise.resolve(f.notch))).app.main(['notch', '--port', 'x'])).toBe(EXIT_USAGE);
  });
});

describe('limnos ui --notch', () => {
  it('serves the notch folder next to the UI, launches the shell, and stops it before the server', async () => {
    const f = fakes();
    const { app, output, interrupt } = setup(new UiCommand(() => Promise.resolve(f.ui), {}, () => Promise.resolve(f.notch)));
    const running = app.main(['ui', '--notch', '--no-open']);
    await tick();
    expect(output()).toContain('Limnos UI on http://127.0.0.1:4400/, and over the notch');
    interrupt();
    expect(await running).toBe(EXIT_OK);
    expect(f.serverCalls[0]?.extraStaticDirs).toEqual(['/pkg/notch/static']);
    expect(f.log).toEqual(['server started', 'shell launched on http://127.0.0.1:4400/', 'shell stopped', 'server closed']);
    expect(output()).not.toContain('the notch shell quit');
  });

  it('keeps the UI running when the shell quits on its own', async () => {
    const f = fakes();
    const { app, output, interrupt } = setup(new UiCommand(() => Promise.resolve(f.ui), {}, () => Promise.resolve(f.notch)));
    const running = app.main(['ui', '--notch', '--no-open']);
    await tick();
    f.exitShell({ code: null, signal: 'SIGKILL' });
    await tick();
    expect(output()).toContain('the notch shell quit (signal SIGKILL); the UI keeps running');
    expect(f.log).not.toContain('server closed');
    interrupt();
    expect(await running).toBe(EXIT_OK);
  });

  it('fails cleanly without the notch package, and never loads it without --notch', async () => {
    const f = fakes();
    const missing = setup(new UiCommand(() => Promise.resolve(f.ui), {}, () => Promise.reject(new Error('Cannot find package'))));
    expect(await missing.app.main(['ui', '--notch'])).toBe(EXIT_USAGE);
    expect(missing.output()).toContain('limnos ui --notch: the notch package (@limnos/notch) is not available');
    expect(f.log).toEqual([]);

    let loaded = false;
    const plain = setup(new UiCommand(() => Promise.resolve(f.ui), {}, () => {
      loaded = true;
      return Promise.resolve(f.notch);
    }));
    const running = plain.app.main(['ui', '--no-open']);
    await tick();
    plain.interrupt();
    expect(await running).toBe(EXIT_OK);
    expect(loaded).toBe(false);
    expect(f.serverCalls[0]?.extraStaticDirs).toBeUndefined();
  });
});
