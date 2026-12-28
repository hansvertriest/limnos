import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReviewFix } from '../../contract/ui-api-contract.js';
import { FileBuddyLogStore, MemoryBuddyLogStore } from './buddy-log-store.js';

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

  it('loads an existing PR review folder unchanged: the same folder, the same files', async () => {
    // A folder as a limnos before step reviews wrote it: `<run>/<pr-key>/`, the key URL-encoded.
    const folder = join(dir, 'r1', 'auth%3A2');
    await mkdir(join(folder, 'dyffle'), { recursive: true });
    await writeFile(join(folder, 'conversation.json'), JSON.stringify({ formatVersion: 1, sessionId: 's0', entries: [{ kind: 'buddy', id: 'e1', at: 'a', text: 'old' }] }));
    await writeFile(join(folder, 'fixes.json'), JSON.stringify({ formatVersion: 1, runId: 'r1', pr: 'auth:2', repo: 'auth', title: 't', fixes: [fix], done: false, nextFix: 2 }));
    const store = new FileBuddyLogStore(dir);
    expect(store.folder('r1', 'auth:2')).toBe(folder);
    expect(await store.load('r1', 'auth:2')).toEqual({
      conversation: { sessionId: 's0', entries: [{ kind: 'buddy', id: 'e1', at: 'a', text: 'old' }] },
      fixes: { fixes: [fix], done: false, nextFix: 2 },
    });
    expect(await store.subjects('r1')).toEqual([{ kind: 'pr', pr: 'auth:2' }]);
  });

  it('keeps a step subject under ~steps/<encoded storage path>/, and lists every subject with a log', async () => {
    const store = new FileBuddyLogStore(dir);
    await store.saveConversation('r1', '~steps/build/02-auth-api/implement', { entries: [] });
    await store.saveFixes('r1', 'auth', { fixes: [], done: false, nextFix: 1 }, { pr: 'auth', repo: 'auth', title: 'auth' });
    await store.saveRunFixes('r1', '# all');
    await mkdir(join(dir, 'r1', 'frontend', 'dyffle'), { recursive: true });
    expect(store.folder('r1', '~steps/build/02-auth-api/implement')).toBe(join(dir, 'r1', '~steps', 'build%2F02-auth-api%2Fimplement'));
    expect(await readdir(join(dir, 'r1', '~steps', 'build%2F02-auth-api%2Fimplement'))).toEqual(['conversation.json']);
    const subjects = await store.subjects('r1');
    expect(subjects).toHaveLength(2);
    expect(subjects).toEqual(expect.arrayContaining([{ kind: 'pr', pr: 'auth' }, { kind: 'step', path: 'build/02-auth-api/implement' }]));
    expect(await store.subjects('nope')).toEqual([]);
  });

  it('lists the subjects of a run in memory too', async () => {
    const store = new MemoryBuddyLogStore();
    await store.saveConversation('r1', '~steps/scope', { entries: [] });
    await store.saveConversation('r2', 'auth', { entries: [] });
    expect(await store.subjects('r1')).toEqual([{ kind: 'step', path: 'scope' }]);
  });
});
