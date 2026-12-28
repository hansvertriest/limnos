import { describe, expect, it } from 'vitest';
import { ReviewReducer, neighbours, nextPollMs, prGroups, selectedPr } from './review-reducer';
import type { ReviewAction } from './review-reducer';
import type { ReviewState } from './review-state';
import { runReview, summary } from './review-fixtures.test-support';

const reducer = new ReviewReducer();

function fold(state: ReviewState, ...actions: ReviewAction[]): ReviewState {
  return actions.reduce((s, a) => reducer.reduce(s, a), state);
}

/** A run with a docs repo (no changes) and a backend stack of two slices. */
const stacked = runReview([
  summary({ repo: 'docs', files: 0 }),
  summary({ id: 'backend:1', repo: 'backend', slice: { index: 1, key: '01-a', id: 'a', title: 'Entity' } }),
  summary({ id: 'backend:2', repo: 'backend', slice: { index: 2, key: '02-b', id: 'b' } }),
]);

describe('review-store reducer', () => {
  it('opens on the first PR with changes when the URL names none, and keeps a PR the URL names', () => {
    expect(fold(reducer.initial('r'), { type: 'list', review: stacked }).pr).toBe('backend:1');
    expect(fold(reducer.initial('r', 'backend:2'), { type: 'list', review: stacked }).pr).toBe('backend:2');
    expect(fold(reducer.initial('r', 'docs'), { type: 'list', review: stacked }).pr).toBe('docs');
    expect(fold(reducer.initial('r', 'gone'), { type: 'list', review: stacked }).pr).toBe('backend:1');
  });

  it('reads a bare repo as its first PR, which is what `<repo>` was before the slice branch existed', () => {
    expect(fold(reducer.initial('r', 'backend'), { type: 'list', review: stacked }).pr).toBe('backend:1');
    const shown = fold(reducer.initial('r'), { type: 'list', review: stacked }, { type: 'select', pr: 'backend:2' });
    expect(shown.pr).toBe('backend:2');
    expect(fold(shown, { type: 'select', pr: undefined }).pr).toBe('backend:1');
  });

  it('walks the PRs in order and groups them per repo for the picker', () => {
    const state = fold(reducer.initial('r', 'backend:1'), { type: 'list', review: stacked });
    expect(selectedPr(state)?.slice?.title).toBe('Entity');
    expect(neighbours(state).prev?.id).toBe('docs');
    expect(neighbours(state).next?.id).toBe('backend:2');
    expect(neighbours(fold(state, { type: 'select', pr: 'backend:2' })).next).toBeUndefined();
    expect(prGroups(stacked).map(g => [g.repo, g.prs.map(pr => pr.id)])).toEqual([['docs', ['docs']], ['backend', ['backend:1', 'backend:2']]]);
  });

  it('polls fast while indexing, slower while the run commits, and stops when settled', () => {
    const at = (review: ReturnType<typeof runReview>): number | null => nextPollMs(fold(reducer.initial('r'), { type: 'list', review }));
    expect(at(runReview([summary({ checks: { status: 'indexing' } })]))).toBe(2000);
    expect(at(runReview([summary()], { partial: true }))).toBe(5000);
    expect(at(runReview([summary()]))).toBeNull();
  });
});
