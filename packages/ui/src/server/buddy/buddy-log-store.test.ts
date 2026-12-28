import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReviewFix } from '../../contract/ui-api-contract.js';
import { FileBuddyLogStore } from './buddy-log-store.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-buddy-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const fix: ReviewFix = { id: 'f1', pr: 'web/app:2', repo: 'web/app', problem: 'p', fix: 'f', priority: 'must', steps: [], createdAt: 'a', updatedAt: 'a' };

describe('FileBuddyLogStore', () => {
  it('loads an empty log when nothing was saved', async () => {
    expect(await new FileBuddyLogStore(dir).load('r1', 'backend')).toEqual({ conversation: { entries: [] }, fixes: { fixes: [], done: false, nextFix: 1 } });
  });

  it('saves the conversation and the fixes with fixes.md under the PR key, and loads them back', async () => {
    const store = new FileBuddyLogStore(dir);
    await store.saveConversation('r1', 'web/app:2', { sessionId: 's1', entries: [{ kind: 'buddy', id: 'e1', at: 'a', text: 'hi' }] });
    await store.saveFixes('r1', 'web/app:2', { fixes: [fix], done: true, doneAt: 'b', nextFix: 4 }, { pr: 'web/app:2', repo: 'web/app', title: 'web/app · 2. API' });
    const folder = join(dir, 'r1', 'web%2Fapp%3A2');
    expect((await readdir(folder)).sort()).toEqual(['conversation.json', 'fixes.json', 'fixes.md']);
    expect(await readFile(join(folder, 'fixes.md'), 'utf8')).toContain('# Fixes: web/app · 2. API (run r1)');
    expect(JSON.parse(await readFile(join(folder, 'fixes.json'), 'utf8'))).toMatchObject({ formatVersion: 1, runId: 'r1', pr: 'web/app:2', repo: 'web/app', title: 'web/app · 2. API', done: true });
    expect(await new FileBuddyLogStore(dir).load('r1', 'web/app:2')).toEqual({
      conversation: { sessionId: 's1', entries: [{ kind: 'buddy', id: 'e1', at: 'a', text: 'hi' }] },
      fixes: { fixes: [fix], done: true, doneAt: 'b', nextFix: 4 },
    });
  });

  it('refuses a log of a newer formatVersion, and reads one without a version as version 1', async () => {
    const folder = join(dir, 'r1', 'backend');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'fixes.json'), JSON.stringify({ fixes: [fix], done: false, nextFix: 2 }));
    expect((await new FileBuddyLogStore(dir).load('r1', 'backend')).fixes.fixes).toEqual([fix]);
    await writeFile(join(folder, 'conversation.json'), JSON.stringify({ formatVersion: 2, entries: [] }));
    await expect(new FileBuddyLogStore(dir).load('r1', 'backend')).rejects.toThrow(/formatVersion 2; this limnos reads up to 1/);
  });
});
