import { describe, expect, it } from 'vitest';
import type { DiffFile } from 'dyffle';
import { diffOnlyIndex } from './diff-only-index.js';

const FILE = { path: 'NOTES.md', status: 'added', additions: 3, deletions: 0, hunks: [] } as unknown as DiffFile;
const FACTS = { title: 'notes', baseRef: 'main', baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40), root: '/repo' };

describe('diffOnlyIndex', () => {
  it('lists every changed file as unindexed', () => {
    const index = diffOnlyIndex([FILE], FACTS);
    expect(index.kind).toBe('merged');
    expect(index.pr?.unindexedFiles.map(file => file.path)).toEqual(['NOTES.md']);
  });

  it('carries empty checks, which dyffle\'s diff view needs to show a merged index', () => {
    const checks = diffOnlyIndex([FILE], FACTS).checks;
    expect(checks?.summary).toMatchObject({ filesChanged: 1, additions: 3, deletions: 0 });
    expect(checks?.danglingReferences).toEqual([]);
    expect(checks?.untested).toEqual([]);
  });
});
