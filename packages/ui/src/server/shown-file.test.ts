import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_SHOWN_BYTES } from '../contract/ui-api-contract.js';
import { ShownFiles } from './shown-file.js';

describe('ShownFiles', () => {
  let dir: string;
  const files = new ShownFiles(10);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shown-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('limits to 1 MiB by default', () => {
    expect(new ShownFiles().limit).toBe(MAX_SHOWN_BYTES);
    expect(MAX_SHOWN_BYTES).toBe(1024 * 1024);
  });

  it('reads a file under and at the limit', async () => {
    await writeFile(join(dir, 'under.txt'), 'héllo');
    await writeFile(join(dir, 'at.txt'), '0123456789');
    expect(await files.read(join(dir, 'under.txt'))).toEqual({ kind: 'text', text: 'héllo', bytes: 6 });
    expect(await files.read(join(dir, 'at.txt'))).toEqual({ kind: 'text', text: '0123456789', bytes: 10 });
  });

  it('answers the size of a file over the limit, without its text', async () => {
    await writeFile(join(dir, 'over.txt'), '0123456789a');
    expect(await files.read(join(dir, 'over.txt'))).toEqual({ kind: 'tooLarge', tooLarge: { bytes: 11, limit: 10 } });
    expect(files.tooLarge(11)).toEqual({ bytes: 11, limit: 10 });
    expect(files.tooLarge(10)).toBeUndefined();
  });

  it('says missing for no file or a folder', async () => {
    await mkdir(join(dir, 'folder'));
    expect(await files.read(join(dir, 'nope.txt'))).toEqual({ kind: 'missing' });
    expect(await files.read(join(dir, 'folder'))).toEqual({ kind: 'missing' });
  });

  it('streams a file raw as plain text, and sends nothing for a missing one', async () => {
    const path = join(dir, 'big log.txt');
    await writeFile(path, 'x'.repeat(50));
    let found: boolean | undefined;
    const server = createServer((request, response) => {
      void files.stream(request.url === '/missing' ? join(dir, 'missing') : path, response).then(ok => {
        found = ok;
        if (!ok) {
          response.writeHead(404).end();
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const answer = await fetch(`${base}/`);
      expect(answer.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(answer.headers.get('content-disposition')).toBe('inline; filename="big_log.txt"');
      expect(await answer.text()).toBe('x'.repeat(50));
      expect((await fetch(`${base}/missing`)).status).toBe(404);
      expect(found).toBe(false);
    } finally {
      server.close();
    }
  });
});
