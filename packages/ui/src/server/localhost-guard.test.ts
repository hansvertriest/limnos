import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { LocalhostGuard } from './ui-http-api.js';

function request(host: string | undefined, origin?: string): IncomingMessage {
  return { headers: { ...host !== undefined ? { host } : {}, ...origin !== undefined ? { origin } : {} } } as IncomingMessage;
}

describe('the localhost guard', () => {
  it('refuses everything before it knows its port', () => {
    expect(new LocalhostGuard().allows(request('127.0.0.1:4317'))).toBe(false);
  });

  it('accepts only loopback names by default, so a LAN host is refused', () => {
    const guard = new LocalhostGuard();
    guard.listenOn(4317);
    expect(guard.allows(request('127.0.0.1:4317'))).toBe(true);
    expect(guard.allows(request('LOCALHOST:4317', 'http://localhost:4317'))).toBe(true);
    expect(guard.allows(request('192.168.1.20:4317'))).toBe(false);
    expect(guard.allows(request('box.local:4317'))).toBe(false);
    expect(guard.allows(request(undefined))).toBe(false);
  });

  it('accepts the LAN names it was given, for Host and Origin, and still refuses any other', () => {
    const guard = new LocalhostGuard();
    guard.listenOn(4317, ['192.168.1.20', 'Box', 'box.local']);
    expect(guard.allows(request('192.168.1.20:4317', 'http://192.168.1.20:4317'))).toBe(true);
    expect(guard.allows(request('box.local:4317', 'http://box.local:4317'))).toBe(true);
    expect(guard.allows(request('box:4317'))).toBe(true);
    expect(guard.allows(request('127.0.0.1:4317'))).toBe(true);
    expect(guard.allows(request('192.168.1.20:4318'))).toBe(false);
    expect(guard.allows(request('evil.example:4317'))).toBe(false);
    expect(guard.allows(request('192.168.1.20:4317', 'http://evil.example'))).toBe(false);
    expect(guard.allows(request('192.168.1.20:4317', 'https://192.168.1.20:4317'))).toBe(false);
  });
});
