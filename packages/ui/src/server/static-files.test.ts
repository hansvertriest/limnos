import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StaticFiles, contentTypeOf } from './static-files.js';

const STATIC = fileURLToPath(new URL('../../static', import.meta.url));

/** A response that records its status, headers and body. */
class RecordedResponse {
  public status = 0;
  public headers: Record<string, string | number> = {};
  public body: Buffer | string | undefined;

  public writeHead(status: number, headers: Record<string, string | number>): this {
    this.status = status;
    this.headers = headers;
    return this;
  }

  public end(body?: Buffer | string): this {
    this.body = body;
    return this;
  }
}

async function serve(files: StaticFiles, path: string): Promise<RecordedResponse> {
  const response = new RecordedResponse();
  await files.serve(path, response as unknown as ServerResponse);
  return response;
}

describe('contentTypeOf', () => {
  it('knows the web app manifest, the service worker and the icons', () => {
    expect(contentTypeOf('manifest.webmanifest')).toBe('application/manifest+json; charset=utf-8');
    expect(contentTypeOf('sw.js')).toBe('text/javascript; charset=utf-8');
    expect(contentTypeOf('icons/favicon.svg')).toBe('image/svg+xml');
    expect(contentTypeOf('icons/icon-192.png')).toBe('image/png');
    expect(contentTypeOf('ICON.PNG')).toBe('image/png');
    expect(contentTypeOf('notes.xyz')).toBe('application/octet-stream');
  });
});

describe('StaticFiles', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'limnos-static-'));
    await writeFile(join(dir, 'index.html'), '<!doctype html>');
    await writeFile(join(dir, 'manifest.webmanifest'), '{}');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the manifest with its content type, revalidated on every load', async () => {
    const response = await serve(new StaticFiles(dir), '/manifest.webmanifest');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/manifest+json; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-cache');
  });

  it('answers index.html for a path that names no file', async () => {
    const response = await serve(new StaticFiles(dir), '/sw.js');
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
  });

  describe('with extra folders', () => {
    let extra: string;
    let later: string;

    beforeEach(async () => {
      extra = await mkdtemp(join(tmpdir(), 'limnos-extra-'));
      later = await mkdtemp(join(tmpdir(), 'limnos-later-'));
      await writeFile(join(extra, 'notch.html'), 'the notch');
      await writeFile(join(extra, 'index.html'), 'not the app');
      await writeFile(join(later, 'notch.html'), 'a later notch');
      await writeFile(join(later, 'only-later.js'), 'later');
    });

    afterEach(async () => {
      await rm(extra, { recursive: true, force: true });
      await rm(later, { recursive: true, force: true });
    });

    it('serves an extra folder at the root, the first one that has the file', async () => {
      const files = new StaticFiles(dir, [extra, later]);
      expect((await serve(files, '/notch.html')).body?.toString()).toBe('the notch');
      expect((await serve(files, '/only-later.js')).body?.toString()).toBe('later');
    });

    it("lets the app's own files win a name clash, and keeps index.html the app's fallback", async () => {
      const files = new StaticFiles(dir, [extra]);
      expect((await serve(files, '/index.html')).body?.toString()).toBe('<!doctype html>');
      expect((await serve(files, '/no/such/page')).body?.toString()).toBe('<!doctype html>');
    });

    it('reaches nothing outside an extra folder', async () => {
      // `later` is a sibling of `extra` in the temp folder, but not one of the served folders.
      const files = new StaticFiles(dir, [extra]);
      const sibling = encodeURIComponent(later.split('/').at(-1) ?? '');
      for (const escape of [`/..%2F${sibling}%2Fonly-later.js`, `/%2e%2e/%2e%2e/${sibling}/only-later.js`, '/../../etc/hosts']) {
        expect((await serve(files, escape)).body?.toString(), escape).toBe('<!doctype html>');
      }
    });
  });
});

describe('the shipped static folder', () => {
  const files = new StaticFiles(STATIC);

  it('serves the service worker from the root, as JavaScript', async () => {
    const response = await serve(files, '/sw.js');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8');
  });

  it('has every icon the manifest and index.html name', async () => {
    const manifest = JSON.parse(await readFile(join(STATIC, 'manifest.webmanifest'), 'utf8')) as { icons: { src: string }[]; start_url: string; scope: string; display: string };
    expect(manifest).toMatchObject({ start_url: './#/', scope: './', display: 'standalone' });
    const html = await readFile(join(STATIC, 'index.html'), 'utf8');
    const linked = [...html.matchAll(/href="\/(icons\/[^"]+)"/g)].map(match => match[1] ?? '');
    for (const src of [...manifest.icons.map(icon => icon.src), ...linked]) {
      expect(existsSync(join(STATIC, src)), src).toBe(true);
    }
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
  });
});
