// The offline shell's service worker (`static/sw.js`, served by StaticFiles) run in a fake worker scope.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../static/sw.js', import.meta.url));
const ORIGIN = 'http://127.0.0.1:4317';

type Listener = (event: unknown) => void;

/** Caches kept in maps, by cache name and key. */
class FakeCaches {
  public readonly stores = new Map<string, Map<string, Response>>();

  public open(name: string): Promise<unknown> {
    const store = this.stores.get(name) ?? new Map<string, Response>();
    this.stores.set(name, store);
    return Promise.resolve({
      addAll: (keys: string[]) => {
        for (const key of keys) {
          store.set(key, new Response(`cached ${key}`));
        }
        return Promise.resolve();
      },
      put: (key: string, response: Response) => {
        store.set(key, response);
        return Promise.resolve();
      },
      match: (key: string) => Promise.resolve(store.get(key)),
    });
  }

  public keys(): Promise<string[]> {
    return Promise.resolve([...this.stores.keys()]);
  }

  public delete(name: string): Promise<boolean> {
    return Promise.resolve(this.stores.delete(name));
  }
}

interface Worker {
  readonly caches: FakeCaches;
  readonly fetch: ReturnType<typeof vi.fn>;
  dispatch(type: string, event: object): Promise<unknown>;
}

async function loadWorker(): Promise<Worker> {
  const listeners = new Map<string, Listener>();
  const caches = new FakeCaches();
  const fetch = vi.fn((request: Request) => Promise.resolve(new Response(`fresh ${new URL(request.url).pathname}`)));
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    skipWaiting: () => Promise.resolve(),
    clients: { claim: () => Promise.resolve() },
  };
  runInNewContext(await readFile(SCRIPT, 'utf8'), { self, caches, fetch, URL, Response, Promise });
  return {
    caches,
    fetch,
    dispatch: async (type, event) => {
      let waited: Promise<unknown> = Promise.resolve();
      let responded: Promise<unknown> | undefined;
      listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => (waited = p), respondWith: (p: Promise<unknown>) => (responded = p) });
      await waited;
      return responded === undefined ? undefined : await responded;
    },
  };
}

function request(path: string, init: { mode?: string; method?: string; accept?: string; origin?: string } = {}): object {
  return { url: `${init.origin ?? ORIGIN}${path}`, method: init.method ?? 'GET', mode: init.mode ?? 'cors', headers: new Headers(init.accept !== undefined ? { accept: init.accept } : {}) };
}

describe('the offline shell service worker', () => {
  let worker: Worker;

  beforeEach(async () => {
    worker = await loadWorker();
  });

  it('precaches the shell on install and drops older shell caches on activate', async () => {
    worker.caches.stores.set('limnos-shell-v0', new Map());
    worker.caches.stores.set('someone-else', new Map());
    await worker.dispatch('install', {});
    await worker.dispatch('activate', {});
    const names = [...worker.caches.stores.keys()];
    expect(names).toContain('someone-else');
    expect(names).not.toContain('limnos-shell-v0');
    const shell = worker.caches.stores.get(names.find(name => name.startsWith('limnos-shell-')) ?? '');
    expect([...shell?.keys() ?? []]).toEqual(expect.arrayContaining(['/index.html', '/assets/main.js', '/assets/main.css', '/manifest.webmanifest', '/icons/icon-192.png']));
  });

  it('never answers /api, event streams, other methods, other origins or paths outside the shell', async () => {
    for (const r of [
      request('/api/runs'),
      request('/api/stream?topics=runs', { accept: 'text/event-stream' }),
      request('/events', { accept: 'text/event-stream' }),
      request('/assets/main.js', { method: 'POST' }),
      request('/assets/main.js', { origin: 'http://elsewhere.test' }),
      request('/review/run/app:1/view'),
      request('/', { mode: 'cors' }),
    ]) {
      expect(await worker.dispatch('fetch', { request: r })).toBeUndefined();
    }
    expect(worker.fetch).not.toHaveBeenCalled();
  });

  it('serves the shell network first and keeps the fresh copy', async () => {
    const response = await worker.dispatch('fetch', { request: request('/assets/main.js') }) as Response;
    expect(await response.text()).toBe('fresh /assets/main.js');
    const page = await worker.dispatch('fetch', { request: request('/', { mode: 'navigate' }) }) as Response;
    expect(await page.text()).toBe('fresh /');
    const store = [...worker.caches.stores.values()][0];
    expect([...store?.keys() ?? []]).toEqual(['/assets/main.js', '/index.html']);
  });

  it('falls back to the cached shell when the server is gone', async () => {
    await worker.dispatch('install', {});
    worker.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    const page = await worker.dispatch('fetch', { request: request('/', { mode: 'navigate' }) }) as Response;
    expect(await page.text()).toBe('cached /index.html');
  });
});
