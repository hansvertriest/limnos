import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ReviewComments } from './review-comments.js';

let dir: string;
let comments: ReviewComments;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-comments-'));
  comments = new ReviewComments(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const facts = (baseCommit: string) => ({ title: 'a', headCommit: 'h', baseCommit });
const removed = { id: 'c1', path: 'app.py', line: 3, side: 'LEFT', body: 'Why gone?', created: 1 };
const added = { id: 'c2', path: 'app.py', line: 5, side: 'RIGHT', body: 'Nice.', created: 2 };
const page = (list: unknown[]): string => JSON.stringify({ body: '', comments: list, viewed: {} });
type Shown = { comments: { id: string; outsideDiff?: boolean; line: number; body: string }[] };

describe('comments on removed lines under two bases', () => {
  it('stamps a removed-line comment with its base; under another base it is outside the diff, a head-side one is shared', () => {
    comments.save('r', 'a', page([removed, added]), facts('run0'));
    const underRun = JSON.parse(comments.read('r', 'a', 'run0')) as Shown;
    expect(underRun.comments.map(c => [c.id, c.outsideDiff])).toEqual([['c1', undefined], ['c2', undefined]]);
    const underParent = JSON.parse(comments.read('r', 'a', 'par0')) as Shown;
    expect(underParent.comments.map(c => [c.id, c.outsideDiff])).toEqual([['c1', true], ['c2', undefined]]);
    expect(comments.promptText('r', 'a', 'par0')).toMatch(/\[c1\][^\n]*outside the diff: made against another base, run0/);
    expect(comments.promptText('r', 'a', 'run0')).not.toContain('another base');
  });

  it('keeps a foreign comment where it was made when a page under another base saves it back, taking only its new text', () => {
    comments.save('r', 'a', page([removed]), facts('run0'));
    const shown = (JSON.parse(comments.read('r', 'a', 'par0')) as Shown).comments[0];
    comments.save('r', 'a', page([{ ...shown, line: 9, body: 'Edited.' }]), facts('par0'));
    const stored = comments.comments('r', 'a').comments[0] as unknown as { line: number; body: string; outsideDiff?: boolean; baseCommit: string };
    expect([stored.line, stored.body, stored.outsideDiff, stored.baseCommit]).toEqual([3, 'Edited.', undefined, 'run0']);
    expect((JSON.parse(comments.read('r', 'a', 'run0')) as Shown).comments[0]?.outsideDiff).toBeUndefined();
  });
});
