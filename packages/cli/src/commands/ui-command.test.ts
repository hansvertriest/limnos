import { describe, expect, it } from 'vitest';
import type { EngineConfig } from '@limnos/engine';
import { CliApp } from '../cli-app.js';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../support/command.js';
import { UiCommand } from './ui-command.js';
import type { UiModule } from './ui-command.js';

function setup(load: () => Promise<UiModule>) {
  let out = '';
  let interrupt: (() => void) | undefined;
  const app = new CliApp([new UiCommand(load)], {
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

describe('limnos ui', () => {
  it('starts the UI with the CLI\'s engine config and closes it on Ctrl-C', async () => {
    const calls: { config: EngineConfig; port?: number; open?: boolean }[] = [];
    let closed = false;
    const { app, output, interrupt } = setup(() => Promise.resolve({
      startUiServer: options => {
        calls.push(options);
        return Promise.resolve({ url: 'http://127.0.0.1:4400/', close: () => {
          closed = true;
          return Promise.resolve();
        } });
      },
    }));
    const running = app.main(['ui', '--port', '4400', '--no-open']);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(output()).toContain('Limnos UI on http://127.0.0.1:4400/');
    interrupt();
    expect(await running).toBe(EXIT_OK);
    expect(closed).toBe(true);
    expect(calls).toEqual([{ config: { projectRoot: '/project', runsDir: '/project/runs' }, port: 4400, open: false }]);
  });

  it('rejects a bad port and reports a missing ui package', async () => {
    expect(await setup(() => Promise.reject(new Error('nope'))).app.main(['ui', '--port', 'x'])).toBe(EXIT_USAGE);
    const missing = setup(() => Promise.reject(new Error('Cannot find package')));
    expect(await missing.app.main(['ui'])).toBe(EXIT_FAILED);
    expect(missing.output()).toContain('the UI package is not available');
  });
});
