import { describe, expect, it } from 'vitest';
import { ReviewReducer, askedSubject, neighbours, nextPollMs, prGroups, reviewLink, selectedOutput, selectedPr, shownFromUrl, shownToUrl, siblings, stepNodes, urlBaseStale } from './review-reducer';
import type { ReviewAction } from './review-reducer';
import type { ReviewShown, ReviewState } from './review-state';
import { runReview, stepList, summary } from './review-fixtures.test-support';

const reducer = new ReviewReducer();

function fold(state: ReviewState, ...actions: ReviewAction[]): ReviewState {
  return actions.reduce((s, a) => reducer.reduce(s, a), state);
}

const pr = (id: string): ReviewShown => ({ kind: 'pr', pr: id });
const step = (path: string, output?: string): ReviewShown => ({ kind: 'step', path, ...output !== undefined ? { output } : {} });

/** A run with a docs repo (no changes) and a backend stack of two slices. */
const stacked = runReview([
  summary({ repo: 'docs', files: 0 }),
  summary({ id: 'backend:1', repo: 'backend', slice: { index: 1, key: '01-a', id: 'a', title: 'Entity' } }),
  summary({ id: 'backend:2', repo: 'backend', slice: { index: 2, key: '02-b', id: 'b' } }),
]);
const steps = stepList();
const both: ReviewAction[] = [{ type: 'list', review: stacked }, { type: 'steps', steps }];

describe('review-store reducer', () => {
  it('opens on the first PR with changes when the URL names none, and keeps a PR the URL names', () => {
    expect(fold(reducer.initial('r'), { type: 'list', review: stacked }).shown).toEqual(pr('backend:1'));
    expect(fold(reducer.initial('r', pr('backend:2')), { type: 'list', review: stacked }).shown).toEqual(pr('backend:2'));
    expect(fold(reducer.initial('r', pr('docs')), { type: 'list', review: stacked }).shown).toEqual(pr('docs'));
    expect(fold(reducer.initial('r', pr('gone')), { type: 'list', review: stacked }).shown).toEqual(pr('backend:1'));
  });

  it('reads a bare repo as its first PR, which is what `<repo>` was before the slice branch existed', () => {
    expect(fold(reducer.initial('r', pr('backend')), { type: 'list', review: stacked }).shown).toEqual(pr('backend:1'));
    const shown = fold(reducer.initial('r'), { type: 'list', review: stacked }, { type: 'select', shown: pr('backend:2') });
    expect(shown.shown).toEqual(pr('backend:2'));
    expect(fold(shown, { type: 'select', shown: undefined }).shown).toEqual(pr('backend:1'));
  });

  it('shows a step output the URL names once the steps are in, its first output when it names none or an unknown one', () => {
    const wanted = reducer.initial('r', step('build/02-b/implement', 'summary'));
    expect(fold(wanted, { type: 'list', review: stacked }).shown).toEqual(step('build/02-b/implement', 'summary'));
    expect(fold(wanted, ...both).shown).toEqual(step('build/02-b/implement', 'summary'));
    expect(fold(reducer.initial('r', step('scope')), ...both).shown).toEqual(step('scope', 'scope.md'));
    expect(fold(reducer.initial('r', step('scope', 'nope')), ...both).shown).toEqual(step('scope', 'scope.md'));
    expect(fold(reducer.initial('r', step('gone')), ...both).shown).toEqual(pr('backend:1'));
    const state = fold(reducer.initial('r'), ...both, { type: 'select', shown: step('scope', 'summary') });
    expect(selectedOutput(state)?.output?.name).toBe('summary');
    expect(selectedPr(state)).toBeUndefined();
  });

  it('falls back to the first step output when no PR has changes, waiting for the steps', () => {
    const flat = runReview([summary({ files: 0 })]);
    const listed = fold(reducer.initial('r'), { type: 'list', review: flat });
    expect(listed.shown).toBeNull();
    expect(fold(listed, { type: 'steps', steps }).shown).toEqual(step('scope', 'scope.md'));
    expect(fold(listed, { type: 'steps-failed', message: 'boom' }).shown).toEqual(pr('backend'));
  });

  it('opens a run without repos on its first step output, with no PRs and no error, in either order of arrival', () => {
    const none = runReview([]);
    const expected = step('scope', 'scope.md');
    const listFirst = fold(reducer.initial('r'), { type: 'list', review: none }, { type: 'steps', steps });
    const stepsFirst = fold(reducer.initial('r'), { type: 'steps', steps }, { type: 'list', review: none });
    for (const state of [listFirst, stepsFirst]) {
      expect(state.shown).toEqual(expected);
      expect(state.listError).toBeNull();
      expect(state.stepsError).toBeNull();
      expect(prGroups(state.list ?? none)).toEqual([]);
      expect(neighbours(state).next).toBeDefined();
    }
  });

  it('keeps the Steps group usable when the PR list fails: the first step output, or the one the URL names, and a later list keeps it', () => {
    const failed: ReviewAction = { type: 'list-failed', message: 'boom', missing: false };
    expect(fold(reducer.initial('r'), failed).shown).toBeNull();
    const shown = fold(reducer.initial('r'), failed, { type: 'steps', steps });
    expect(shown.shown).toEqual(step('scope', 'scope.md'));
    expect(fold(reducer.initial('r'), { type: 'steps', steps }, failed).shown).toEqual(step('scope', 'scope.md'));
    expect(fold(reducer.initial('r', step('build/02-b/implement')), failed, { type: 'steps', steps }).shown).toEqual(step('build/02-b/implement', 'summary'));
    expect(neighbours(shown).next).toEqual(step('scope', 'summary'));
    expect(fold(shown, { type: 'list', review: stacked }).shown).toEqual(step('scope', 'scope.md'));
  });

  it('keeps the output shown through a reload of the steps, and lists the nodes in run order', () => {
    const state = fold(reducer.initial('r', step('build/01-a/implement', 'summary')), ...both);
    expect(fold(state, { type: 'steps', steps: stepList() }).shown).toEqual(step('build/01-a/implement', 'summary'));
    expect(stepNodes(steps).map(n => n.path)).toEqual(['scope', 'build/01-a/implement', 'build/02-b/implement']);
  });

  it('round-trips the subject shown through the URL, a PR by its id and a step by its subject key', () => {
    for (const shown of [pr('backend:2'), step('build/01-a/implement', 'summary')]) {
      const url = shownToUrl(shown);
      expect(shownFromUrl(url.subject, url.output)).toEqual(shown);
    }
    expect(shownToUrl(step('scope', 'scope.md'))).toEqual({ subject: '~steps/scope', output: 'scope.md' });
    expect(shownFromUrl('~steps/', undefined)).toBeUndefined();
    expect(shownFromUrl(undefined, 'x')).toBeUndefined();
  });

  it('walks the step outputs, then the PRs, in order and groups the PRs per repo for the picker', () => {
    const state = fold(reducer.initial('r', pr('backend:1')), ...both);
    expect(selectedPr(state)?.slice?.title).toBe('Entity');
    expect(neighbours(state).prev).toEqual(pr('docs'));
    expect(neighbours(state).next).toEqual(pr('backend:2'));
    expect(neighbours(fold(state, { type: 'select', shown: pr('backend:2') })).next).toBeUndefined();
    expect(neighbours(fold(state, { type: 'select', shown: pr('docs') })).prev).toEqual(step('build/02-b/implement', 'summary'));
    expect(neighbours(fold(state, { type: 'select', shown: step('scope', 'scope.md') }))).toEqual({ next: step('scope', 'summary') });
    expect(prGroups(stacked).map(g => [g.repo, g.prs.map(p => p.id)])).toEqual([['docs', ['docs']], ['backend', ['backend:1', 'backend:2']]]);
  });

  it('polls fast while indexing, slower while the run commits, and stops when settled', () => {
    const at = (review: ReturnType<typeof runReview>): number | null => nextPollMs(fold(reducer.initial('r'), { type: 'list', review }));
    expect(at(runReview([summary({ checks: { status: 'indexing' } })]))).toBe(2000);
    expect(at(runReview([summary()], { partial: true }))).toBe(5000);
    expect(at(runReview([summary()]))).toBeNull();
  });
});

describe('step-review', () => {
  it('sets the node\'s viewed ticks and comment counts from its saved review and recounts the progress', () => {
    const state = fold(reducer.initial('r'), { type: 'steps', steps: stepList() });
    const next = fold(state, {
      type: 'step-review',
      review: { path: 'build/02-b/implement', comments: [{ id: 'c', output: 'summary', line: 1, text: 't', createdAt: '', updatedAt: '' }], overall: '', viewed: ['summary'] },
    });
    const node = stepNodes(next.steps).find(n => n.path === 'build/02-b/implement');
    expect(node?.outputs[0]).toMatchObject({ viewed: true, comments: 1 });
    expect(next.steps?.progress).toEqual({ viewed: 2, present: 4 });
    // Other nodes keep their marks.
    expect(stepNodes(next.steps)[0]?.outputs[0]?.viewed).toBe(true);
  });
});

describe('step-fixes', () => {
  it('sets one node\'s fix count from its buddy\'s fix list, a sub-step\'s too, and leaves the others', () => {
    const state = fold(reducer.initial('r'), { type: 'steps', steps: stepList() });
    const next = fold(state, { type: 'step-fixes', path: 'build/01-a/implement', count: 3 });
    expect(stepNodes(next.steps).find(n => n.path === 'build/01-a/implement')?.fixes).toBe(3);
    expect(stepNodes(next.steps).find(n => n.path === 'scope')?.fixes).toBe(1);
    const top = fold(next, { type: 'step-fixes', path: 'scope', count: 0 });
    expect(stepNodes(top.steps).find(n => n.path === 'scope')?.fixes).toBe(0);
  });

  it('keeps the same list when the count is unchanged or the step isn\'t listed', () => {
    const state = fold(reducer.initial('r'), { type: 'steps', steps: stepList() });
    expect(fold(state, { type: 'step-fixes', path: 'scope', count: 1 }).steps).toBe(state.steps);
    expect(fold(state, { type: 'step-fixes', path: 'gone', count: 4 }).steps).toBe(state.steps);
    expect(fold(reducer.initial('r'), { type: 'step-fixes', path: 'scope', count: 4 }).steps).toBeNull();
  });
});

describe('review links', () => {
  const pr: ReviewShown = { kind: 'pr', pr: 'backend:2' };
  const step: ReviewShown = { kind: 'step', path: 'scope', output: 'scope' };

  it('keeps the base asked for in every pick, so a picker click does not reset it', () => {
    expect(reviewLink({ runId: 'r', base: 'parent' }, pr)).toEqual({ screen: 'review', runId: 'r', subject: 'backend:2', base: 'parent' });
    expect(reviewLink({ runId: 'r', base: 'run' }, step, 'classic')).toEqual({ screen: 'review', runId: 'r', subject: '~steps/scope', output: 'scope', base: 'run' });
    expect(reviewLink({ runId: 'r', base: 'parent' }, pr, 'classic')).toMatchObject({ view: 'classic', base: 'parent' });
  });

  it('writes no base while the default is shown, and lets the toggle set or drop one', () => {
    expect(reviewLink({ runId: 'r', base: null }, pr)).not.toHaveProperty('base');
    expect(reviewLink({ runId: 'r', base: null }, pr, undefined, 'run')).toMatchObject({ base: 'run' });
    expect(reviewLink({ runId: 'r', base: 'parent' }, pr, undefined, null)).not.toHaveProperty('base');
  });

  it('says the URL is stale when it names a base the store fell back from', () => {
    expect(urlBaseStale('parent', { base: null })).toBe(true);
    expect(urlBaseStale('parent', { base: 'parent' })).toBe(false);
    expect(urlBaseStale(undefined, { base: null })).toBe(false);
  });
});

describe('a phone\'s route', () => {
  const prs = runReview([summary({ id: 'backend:1', repo: 'backend' }), summary({ id: 'backend:2', repo: 'backend' })]);
  const state: ReviewState = { ...reducer.initial('r'), list: prs, steps: stepList() };

  it('finds what it names, a bare repo and a step without an output too, and never falls back to another subject', () => {
    expect(askedSubject(state, { kind: 'pr', pr: 'backend:2' })).toEqual({ kind: 'pr', pr: 'backend:2' });
    expect(askedSubject(state, { kind: 'pr', pr: 'backend' })).toEqual({ kind: 'pr', pr: 'backend:1' });
    expect(askedSubject(state, { kind: 'step', path: 'scope' })).toEqual({ kind: 'step', path: 'scope', output: 'scope.md' });
    expect(askedSubject(state, { kind: 'pr', pr: 'gone' })).toBe('missing');
    expect(askedSubject(state, { kind: 'step', path: 'gone' })).toBe('missing');
  });

  it('waits for its own list only, and is missing when that failed', () => {
    const steps = { ...state, list: null };
    expect(askedSubject(steps, { kind: 'pr', pr: 'backend:2' })).toBe('loading');
    expect(askedSubject(steps, { kind: 'step', path: 'scope', output: 'summary' })).toEqual({ kind: 'step', path: 'scope', output: 'summary' });
    expect(askedSubject({ ...steps, listError: { message: 'x', missing: false } }, { kind: 'pr', pr: 'backend:2' })).toBe('missing');
    expect(askedSubject({ ...state, steps: null }, { kind: 'step', path: 'scope' })).toBe('loading');
  });

  it('steps through the PRs or the outputs, never from one into the other', () => {
    const last: ReviewShown = { kind: 'step', path: 'build/02-b/implement', output: 'summary' };
    expect(neighbours({ ...state, shown: last }).next).toEqual({ kind: 'pr', pr: 'backend:1' });
    expect(siblings(state, last)).toEqual({ prev: { kind: 'step', path: 'build/01-a/implement', output: 'summary' } });
    expect(siblings(state, { kind: 'pr', pr: 'backend:1' })).toEqual({ next: { kind: 'pr', pr: 'backend:2' } });
  });
});
