import { describe, expect, it, vi } from 'vitest';
import { ShellWorker } from './shell-worker';

describe('ShellWorker', () => {
  it('registers /sw.js at the root scope in a secure context', async () => {
    const register = vi.fn(() => Promise.resolve({}));
    expect(await new ShellWorker({ isSecureContext: true, serviceWorker: { register } }).register()).toBe(true);
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
  });

  it('does nothing outside a secure context (plain http on the LAN)', async () => {
    const register = vi.fn(() => Promise.resolve({}));
    expect(await new ShellWorker({ isSecureContext: false, serviceWorker: { register } }).register()).toBe(false);
    expect(register).not.toHaveBeenCalled();
  });

  it('does nothing when the browser has no service workers', async () => {
    expect(await new ShellWorker({ isSecureContext: true, serviceWorker: undefined }).register()).toBe(false);
  });

  it('swallows a failed registration', async () => {
    const register = vi.fn(() => Promise.reject(new Error('SecurityError')));
    expect(await new ShellWorker({ isSecureContext: true, serviceWorker: { register } }).register()).toBe(false);
  });
});
