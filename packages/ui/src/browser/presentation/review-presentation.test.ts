import { describe, expect, it } from 'vitest';
import { checksView, noChangesReason, plural, prCounts, prName, prState, reviewSummary, summaryParts } from './review-presentation';
import { runReview, summary } from '../state/review-fixtures.test-support';

describe('review-presentation', () => {
  it('words counts in the right number', () => {
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(0, 'file')).toBe('0 files');
    expect(plural(2, 'fix', 'fixes')).toBe('2 fixes');
    expect(prCounts(summary({ files: 1, additions: 3, deletions: 1, counts: undefined }))).toBe('1 file +3 −1');
    expect(prCounts(summary({ files: 0 }))).toBe('no changes');
  });

  it('names a PR by its place in the stack and shows its checks state', () => {
    const slice = summary({ id: 'backend:2', slice: { index: 2, key: '02-api', id: 'api', title: 'Auth API' } });
    expect(prName(slice, 3)).toBe('PR 2 of 3 · Auth API');
    expect(prName(summary({ slice: { index: 1, key: '01-a', id: 'a' } }), 1)).toBe('PR 1 of 1 · a');
    expect(prName(summary(), 1)).toBe('whole run');
    expect(prState(summary()).label).toBe('checks ready');
    expect(prState(summary({ checks: { status: 'indexing' } })).kind).toBe('indexing');
    expect(prState(summary({ checks: { status: 'unsupported' } })).label).toBe('plain diff');
  });

  it('shows indexing progress and the plain-diff fallbacks', () => {
    expect(checksView('backend', { status: 'indexing', progress: { phase: 'base', done: 412, total: 690 } }))
      .toMatchObject({ kind: 'indexing', text: 'Indexing backend: 412 / 690 files. The plain diff is usable meanwhile.' });
    expect(checksView('backend', { status: 'indexing' }).fraction).toBeUndefined();
    expect(checksView('docs', { status: 'unsupported' }).kind).toBe('plain');
    expect(checksView('docs', { status: 'failed', message: 'oops' }).text).toContain('(oops)');
  });

  it('sums the strip over repos with changes', () => {
    const parts = summaryParts(reviewSummary(runReview([
      summary(),
      summary({ repo: 'frontend', counts: undefined, checks: { status: 'indexing' } }),
      summary({ repo: 'docs', files: 0 }),
    ])));
    expect(parts).toEqual(['2 PRs', '3 changed symbols in backend and frontend', '2 need a look', '1 change no test reaches', 'checks are indexing']);
    expect(summaryParts(reviewSummary(runReview([summary({ files: 0 })])))).toEqual(['this run changed no code']);
    expect(summaryParts(reviewSummary(runReview([summary({ counts: undefined, checks: { status: 'unsupported' } })]))))
      .toEqual(['1 PR', '2 changed files in backend (+10 −4)']);
  });

  it('says why a PR has no changes', () => {
    expect(noChangesReason(summary({ files: 0, commits: 0 }))).toContain('no step committed');
    expect(noChangesReason(summary({ files: 0, partial: true }))).toContain('Nothing is committed');
  });
});
