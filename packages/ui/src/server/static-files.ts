import { readFile, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { extname, join, normalize, relative, isAbsolute } from 'node:path';

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

/** The content type a file is served with, by its extension; `application/octet-stream` when unknown. */
export function contentTypeOf(file: string): string {
  return TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Serves the prebuilt browser bundle from one folder, no CDN. A path that names no file gets
 * `index.html` (the app routes by hash), and nothing outside the folder is reachable. The folder's
 * root also holds what the app needs to install: `manifest.webmanifest`, the icons under `icons/`,
 * and the offline shell's `sw.js`, served from `/` so its scope is the whole app. Everything goes
 * out with `cache-control: no-cache`, so the browser revalidates the worker and the bundle.
 * @mechanic ui-server
 */
export class StaticFiles {
  constructor(private readonly dir: string) {}

  public async serve(pathname: string, response: ServerResponse): Promise<void> {
    const file = (await this.fileFor(pathname)) ?? join(this.dir, 'index.html');
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('the UI bundle is missing: run `npm run build`');
      return;
    }
    response.writeHead(200, {
      'content-type': contentTypeOf(file),
      'content-length': body.length,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    response.end(body);
  }

  /** The file a URL path names inside the folder, or undefined. */
  private async fileFor(pathname: string): Promise<string | undefined> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return undefined;
    }
    const file = join(this.dir, normalize(decoded));
    const rel = relative(this.dir, file);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      return undefined;
    }
    try {
      return (await stat(file)).isFile() ? file : undefined;
    } catch {
      return undefined;
    }
  }
}
