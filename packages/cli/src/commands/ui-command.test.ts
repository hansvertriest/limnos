import { describe, expect, it } from 'vitest';
import type { EngineConfig } from '@limnos/engine';
import { CliApp } from '../cli-app.js';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE } from '../support/command.js';
import { UiCommand } from './ui-command.js';
import type { UiModule } from './ui-command.js';

function setup(load: () => Promise<UiModule>, env: Record<string, string> = {}) {
  let out = '';
  let interrupt: (() => void) | undefined;
  const app = new CliApp([new UiCommand(load, env)], {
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
    expect(output()).not.toContain('on the LAN');
    interrupt();
    expect(await running).toBe(EXIT_OK);
    expect(closed).toBe(true);
    expect(calls).toEqual([{ config: { projectRoot: '/project', runsDir: '/project/runs' }, port: 4400, open: false }]);
  });

  it('passes --host through and warns with the LAN URLs when the server is open to the LAN', async () => {
    const calls: { host?: string }[] = [];
    const { app, output, interrupt } = setup(() => Promise.resolve({
      startUiServer: options => {
        calls.push(options);
        return Promise.resolve({ url: 'http://127.0.0.1:4317/', lanUrls: ['http://192.168.1.20:4317/', 'http://box.local:4317/'], close: () => Promise.resolve() });
      },
    }));
    const running = app.main(['ui', '--host', '0.0.0.0', '--no-open']);
    await new Promise(resolve => setTimeout(resolve, 10));
    interrupt();
    expect(await running).toBe(EXIT_OK);
    expect(calls[0]?.host).toBe('0.0.0.0');
    expect(output()).toContain('on the LAN: http://192.168.1.20:4317/');
    expect(output()).toContain('on the LAN: http://box.local:4317/');
    expect(output()).toContain('anyone who can reach it can start paid agent runs');
  });

  it('rejects a bad port and reports a missing ui package', async () => {
    expect(await setup(() => Promise.reject(new Error('nope'))).app.main(['ui', '--port', 'x'])).toBe(EXIT_USAGE);
    expect(await setup(() => Promise.reject(new Error('nope'))).app.main(['ui', '--host', ' '])).toBe(EXIT_USAGE);
    const missing = setup(() => Promise.reject(new Error('Cannot find package')));
    expect(await missing.app.main(['ui'])).toBe(EXIT_FAILED);
    expect(missing.output()).toContain('the UI package is not available');
  });

  it('passes the speech URLs from the flags, else from the environment', async () => {
    const calls: { speech?: { whisperUrl?: string; ttsUrl?: string } }[] = [];
    const ui = (): Promise<UiModule> => Promise.resolve({
      startUiServer: options => {
        calls.push(options);
        return Promise.resolve({ url: 'http://127.0.0.1:4317/', close: () => Promise.resolve() });
      },
    });
    const flags = setup(ui, { LIMNOS_WHISPER_URL: 'http://env-whisper:1', LIMNOS_TTS_URL: 'http://env-tts:2' });
    const running = flags.app.main(['ui', '--no-open', '--whisper-url', 'https://whisper.example:8448']);
    await new Promise(resolve => setTimeout(resolve, 10));
    flags.interrupt();
    expect(await running).toBe(EXIT_OK);
    expect(calls[0]?.speech).toEqual({ whisperUrl: 'https://whisper.example:8448', ttsUrl: 'http://env-tts:2', ttsModel: 'kokoro', ttsVoice: 'af_heart' });
    expect(flags.output()).toContain('voice: speech to text https://whisper.example:8448, reading aloud http://env-tts:2 (kokoro, voice af_heart)');

    const none = setup(ui);
    const plain = none.app.main(['ui', '--no-open']);
    await new Promise(resolve => setTimeout(resolve, 10));
    none.interrupt();
    expect(await plain).toBe(EXIT_OK);
    expect(calls[1]?.speech).toBeUndefined();
    expect(none.output()).toContain('voice: speech to text off, reading aloud off');
  });

  it('passes the TTS model and voice from the flags, else the environment, else Kokoro\'s af_heart', async () => {
    const calls: { speech?: object }[] = [];
    const ui = (): Promise<UiModule> => Promise.resolve({
      startUiServer: options => {
        calls.push(options);
        return Promise.resolve({ url: 'http://127.0.0.1:4317/', close: () => Promise.resolve() });
      },
    });
    const flagged = setup(ui, { LIMNOS_TTS_MODEL: 'env-model', LIMNOS_TTS_VOICE: 'env-voice' });
    const running = flagged.app.main(['ui', '--no-open', '--tts-url', 'http://127.0.0.1:8880', '--tts-voice', 'bf_emma']);
    await new Promise(resolve => setTimeout(resolve, 10));
    flagged.interrupt();
    expect(await running).toBe(EXIT_OK);
    expect(calls[0]?.speech).toEqual({ ttsUrl: 'http://127.0.0.1:8880', ttsModel: 'env-model', ttsVoice: 'bf_emma' });
    const plain = setup(ui);
    const second = plain.app.main(['ui', '--no-open', '--tts-url', 'http://127.0.0.1:8880', '--tts-model', 'tts-1']);
    await new Promise(resolve => setTimeout(resolve, 10));
    plain.interrupt();
    expect(await second).toBe(EXIT_OK);
    expect(calls[1]?.speech).toEqual({ ttsUrl: 'http://127.0.0.1:8880', ttsModel: 'tts-1', ttsVoice: 'af_heart' });
  });

  it('passes the spoken rundown switch and model from the flags, else the environment', async () => {
    const calls: { speech?: object }[] = [];
    const ui = (): Promise<UiModule> => Promise.resolve({
      startUiServer: options => {
        calls.push(options);
        return Promise.resolve({ url: 'http://127.0.0.1:4317/', close: () => Promise.resolve() });
      },
    });
    const run = async (argv: string[], env: Record<string, string> = {}): Promise<string> => {
      const world = setup(ui, env);
      const running = world.app.main(['ui', '--no-open', '--tts-url', 'http://127.0.0.1:8880', ...argv]);
      await new Promise(resolve => setTimeout(resolve, 10));
      world.interrupt();
      expect(await running).toBe(EXIT_OK);
      return world.output();
    };
    expect(await run([])).toContain('spoken rundown haiku');
    expect(calls[0]?.speech).not.toHaveProperty('rundown');
    expect(await run(['--no-rundown'])).toContain('spoken rundown off');
    expect(calls[1]?.speech).toMatchObject({ rundown: false });
    await run([], { LIMNOS_RUNDOWN_MODEL: 'claude-haiku-4-5' });
    expect(calls[2]?.speech).toMatchObject({ rundownModel: 'claude-haiku-4-5' });
    await run(['--rundown-model', 'sonnet'], { LIMNOS_RUNDOWN_MODEL: 'claude-haiku-4-5' });
    expect(calls[3]?.speech).toMatchObject({ rundownModel: 'sonnet' });
  });

  it('rejects a speech URL that is not http(s)', async () => {
    const bad = setup(() => Promise.reject(new Error('not loaded')));
    expect(await bad.app.main(['ui', '--tts-url', 'ftp://x'])).toBe(EXIT_USAGE);
    expect(bad.output()).toContain('--tts-url must be an http(s) URL');
    expect(await setup(() => Promise.reject(new Error('not loaded')), { LIMNOS_WHISPER_URL: 'nonsense' }).app.main(['ui'])).toBe(EXIT_USAGE);
  });
});
