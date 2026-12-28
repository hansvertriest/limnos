import { describe, expect, it } from 'vitest';
import type { ProcessTable } from '../config/engine-config.js';
import type { RunClaim } from '../run/run.js';
import { RunClaims } from './run-claim.js';
import type { ClaimStore } from './run-claim.js';

/** An in-memory claim store that creates exclusively, like `claim.json` with `wx`. */
function memoryStore(initial?: RunClaim): ClaimStore & { claim: RunClaim | undefined } {
  const store = {
    claim: initial,
    createClaim(_id: string, claim: RunClaim) {
      if (store.claim !== undefined) {
        return Promise.resolve('held' as const);
      }
      store.claim = claim;
      return Promise.resolve('taken' as const);
    },
    readClaim: () => Promise.resolve(store.claim),
    removeClaim: () => {
      store.claim = undefined;
      return Promise.resolve();
    },
  };
  return store;
}

const NOW = new Date('2026-12-28T12:00:00Z');
const self = { pid: 100, host: 'here' };

function claims(store: ClaimStore, alive: (pid: number) => boolean = () => true): RunClaims {
  const processes: ProcessTable = { self, isAlive: alive };
  return new RunClaims(store, processes, () => NOW, 60_000);
}

describe('run claims', () => {
  it('refuses a second take in this process before the first has returned', async () => {
    const store = memoryStore();
    const runClaims = claims(store);
    const [first, second] = await Promise.all([runClaims.take('r'), runClaims.take('r')]);
    expect(typeof first).toBe('object');
    expect(second).toBe('held');
    await (first as { release(): Promise<void> }).release();
    expect(store.claim).toBeUndefined();
    expect(typeof await runClaims.take('r')).toBe('object');
  });

  it('refuses a fresh claim held by a live process', async () => {
    const store = memoryStore({ pid: 200, host: 'here', claimedAt: NOW.toISOString() });
    expect(await claims(store).take('r')).toBe('held');
  });

  it('takes over a claim whose process on this host is gone', async () => {
    const store = memoryStore({ pid: 200, host: 'here', claimedAt: NOW.toISOString() });
    const claim = await claims(store, pid => pid !== 200).take('r');
    expect(typeof claim).toBe('object');
    expect(store.claim).toMatchObject({ pid: 100, host: 'here' });
  });

  it('takes over a claim from another host once it is older than the stale time', async () => {
    const store = memoryStore({ pid: 200, host: 'elsewhere', claimedAt: new Date(NOW.getTime() - 61_000).toISOString() });
    expect(typeof await claims(store).take('r')).toBe('object');
    expect(store.claim).toMatchObject({ pid: 100 });
  });

  it('says no-run when the run does not exist', async () => {
    const store = { ...memoryStore(), createClaim: () => Promise.resolve('no-run' as const) };
    expect(await claims(store).take('r')).toBe('no-run');
  });
});
