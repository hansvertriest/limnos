import { describe, expect, it } from 'vitest';
import { DiffRejected, applyUnifiedDiff, createUnifiedDiff, createsFile } from './unified-diff.js';

const TEXT = 'one\ntwo\nthree\nfour\n';

describe('applyUnifiedDiff', () => {
  it('applies a hunk at its line, and where its lines moved to', () => {
    const diff = '--- a/context/x.md\n+++ b/context/x.md\n@@ -2,2 +2,3 @@\n two\n+two and a half\n three\n';
    expect(applyUnifiedDiff(TEXT, diff, 'context/x.md')).toBe('one\ntwo\ntwo and a half\nthree\nfour\n');
    expect(applyUnifiedDiff(`zero\n${TEXT}`, diff, 'context/x.md')).toBe('zero\none\ntwo\ntwo and a half\nthree\nfour\n');
  });

  it('makes a new file from /dev/null', () => {
    const diff = '--- /dev/null\n+++ b/context/new.md\n@@ -0,0 +1,2 @@\n+Rule.\n+Another.\n';
    expect(createsFile(diff)).toBe(true);
    expect(applyUnifiedDiff('', diff, 'context/new.md')).toBe('Rule.\nAnother.\n');
  });

  it('refuses a new-file diff on a text that is already there, instead of prepending to it', () => {
    const diff = '--- /dev/null\n+++ b/context/new.md\n@@ -0,0 +1,1 @@\n+Rule.\n';
    expect(() => applyUnifiedDiff('Old rule.\n', diff, 'context/new.md')).toThrow(/already exists/);
  });

  it('refuses a stale diff, another file\'s diff, and one without hunks', () => {
    expect(() => applyUnifiedDiff(TEXT, '@@ -2,1 +2,1 @@\n-deux\n+2\n', 'x')).toThrow(DiffRejected);
    expect(() => applyUnifiedDiff(TEXT, '--- a/y\n+++ b/y\n@@ -1 +1 @@\n-one\n+1\n', 'x')).toThrow(/not of x/);
    expect(() => applyUnifiedDiff(TEXT, 'just words', 'x')).toThrow(DiffRejected);
  });
});

describe('createUnifiedDiff', () => {
  it('makes a diff that applies back, and nothing for the same text', () => {
    const after = 'one\nTWO\nthree\nfour\nfive\n';
    const diff = createUnifiedDiff(TEXT, after, 'x.md');
    expect(diff).toContain('--- a/x.md\n+++ b/x.md\n@@ -1,4 +1,5 @@\n one\n-two\n+TWO\n');
    expect(applyUnifiedDiff(TEXT, diff, 'x.md')).toBe(after);
    expect(createUnifiedDiff(TEXT, TEXT, 'x.md')).toBe('');
  });

  it('splits far apart changes into hunks, and diffs a new file from /dev/null', () => {
    const long = Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n') + '\n';
    const changed = long.replace('l2\n', 'L2\n').replace('l25\n', 'L25\n');
    const diff = createUnifiedDiff(long, changed, 'y');
    expect(diff.match(/^@@/gm)).toHaveLength(2);
    expect(applyUnifiedDiff(long, diff, 'y')).toBe(changed);
    expect(createUnifiedDiff(undefined, 'a\n', 'n.md')).toBe('--- /dev/null\n+++ b/n.md\n@@ -0,0 +1,1 @@\n+a\n');
  });
});
