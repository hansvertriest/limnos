import { describe, expect, it } from 'vitest';
import { ReviewReducer, isViewed, nextPollMs, prIsStale, reviewContext, viewedCount } from './review-reducer';
import type { ReviewAction } from './review-reducer';
import type { ReviewState } from './review-state';
import { prReview, runReview, summary } from './review-fixtures.test-support';

const reducer = new ReviewReducer();

function fold(state: ReviewState, ...actions: ReviewAction[]): ReviewState {
  return actions.reduce((s, a) => reducer.reduce(s, a), state);
}

const SVC = 'src/orders/orders.service.ts';
const PRICE = `${SVC}#OrdersService.priceFor`;

describe('review-store reducer', () => {
  it('opens on the first PR with changes when the URL names none, and keeps a repo the URL names', () => {
    const list = runReview([summary({ repo: 'docs', files: 0 }), summary({ repo: 'backend' })]);
    expect(fold(reducer.initial('r'), { type: 'list', review: list }).selection.repo).toBe('backend');
    expect(fold(reducer.initial('r', { repo: 'docs' }), { type: 'list', review: list }).selection.repo).toBe('docs');
    expect(fold(reducer.initial('r', { repo: 'gone' }), { type: 'list', review: list }).selection.repo).toBe('backend');
  });

  it('derives the file from a symbol and drops a symbol or pinned line that leaves its file', () => {
    const start = reducer.initial('r', { repo: 'backend', sym: PRICE });
    expect(start.selection).toMatchObject({ repo: 'backend', file: SVC, symbol: PRICE });
    const line = { repo: 'backend', file: SVC, symbol: PRICE, side: 'o' as const, line: 5, t: '-' as const, text: 'old', steps: [] };
    const pinned = fold(start, { type: 'pin', line });
    expect(pinned.selection.line).toEqual(line);
    // Another symbol in the same file keeps the pinned line; another file drops both.
    expect(fold(pinned, { type: 'select', symbol: `${SVC}#OrdersService.create` }).selection.line).toEqual(line);
    const other = fold(pinned, { type: 'select', file: 'README.md' });
    expect(other.selection).toEqual({ repo: 'backend', file: 'README.md', symbol: null, line: null });
    // A new repo clears everything below it.
    expect(fold(pinned, { type: 'select', repo: 'frontend' }).selection).toEqual({ repo: 'frontend', file: null, symbol: null, line: null });
  });

  it('keeps a loaded review when a refresh fails', () => {
    const loaded = fold(reducer.initial('r'), { type: 'pr', repo: 'backend', review: prReview() });
    const after = fold(loaded, { type: 'pr-loading', repo: 'backend' }, { type: 'pr-failed', repo: 'backend', message: 'boom' });
    expect(after.prs['backend']?.kind).toBe('ready');
    expect(fold(reducer.initial('r'), { type: 'pr-failed', repo: 'x', message: 'boom' }).prs['x']).toEqual({ kind: 'error', message: 'boom' });
  });

  it('marks a file viewed at its diff, so a changed diff is not viewed any more', () => {
    const review = prReview();
    const target = review.files[0];
    if (target === undefined) {
      throw new Error('fixture');
    }
    const state = fold(reducer.initial('r'), { type: 'pr', repo: 'backend', review }, { type: 'viewed', repo: 'backend', file: target, on: true });
    expect(isViewed(state, 'backend', target)).toBe(true);
    expect(viewedCount(state, review)).toEqual({ viewed: 1, total: 2 });
    const changed = { ...target, hunks: [...target.hunks, ...target.hunks] };
    expect(isViewed(state, 'backend', changed)).toBe(false);
    expect(isViewed(fold(state, { type: 'viewed', repo: 'backend', file: target, on: false }), 'backend', target)).toBe(false);
  });

  it('resolves the selection for the buddy: PR summary, file, symbol, pinned line and step labels', () => {
    const state = fold(
      reducer.initial('r', { sym: PRICE }),
      { type: 'list', review: runReview() },
      { type: 'select', repo: 'backend', symbol: PRICE },
      { type: 'pr', repo: 'backend', review: prReview() },
    );
    const context = reviewContext(state);
    expect(context.repo).toBe('backend');
    expect(context.summary?.repo).toBe('backend');
    expect(context.file?.path).toBe(SVC);
    expect(context.symbol?.name).toBe('OrdersService.priceFor');
    expect(context.steps).toEqual(['build:01/implement']);
    expect(context.line).toBeNull();
  });

  it('polls fast while indexing, slower while the run commits, and stops when settled', () => {
    const at = (review: ReturnType<typeof runReview>): number | null => nextPollMs(fold(reducer.initial('r'), { type: 'list', review }));
    expect(at(runReview([summary({ checks: { status: 'indexing' } })]))).toBe(2000);
    expect(at(runReview([summary()], { partial: true }))).toBe(5000);
    expect(at(runReview([summary()]))).toBeNull();
  });

  it('refetches a PR only when its head or checks state moved', () => {
    const ready = { kind: 'ready' as const, review: prReview() };
    expect(prIsStale(undefined, summary())).toBe(true);
    expect(prIsStale(ready, summary())).toBe(false);
    expect(prIsStale(ready, summary({ headSha: 'n'.repeat(40) }))).toBe(true);
    expect(prIsStale(ready, summary({ checks: { status: 'indexing' } }))).toBe(true);
    expect(prIsStale({ kind: 'loading' }, summary())).toBe(false);
  });
});
