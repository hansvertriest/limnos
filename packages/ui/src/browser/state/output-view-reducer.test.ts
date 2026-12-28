import { describe, expect, it } from 'vitest';
import type { OutputReview } from '../../contract/ui-api-contract';
import { canComment, commentsByLine, OutputViewReducer } from './output-view-reducer';
import type { OutputViewState } from './output-view-state';

const reducer = new OutputViewReducer();

function ready(type: 'md' | 'json' = 'md'): OutputViewState {
  const opened = reducer.reduce(null, {
    type: 'open', runId: 'r', path: 'scope', label: 'scope', output: 'scope.md', availability: { kind: 'ready' }, viewed: false,
    content: { name: 'scope.md', text: type === 'md' ? '# Scope\n\ntext' : '{"a":1}', type, hash: 'a'.repeat(64) },
  });
  if (opened === null) {
    throw new Error('not opened');
  }
  return opened;
}

const review = (overrides: Partial<OutputReview> = {}): OutputReview => ({
  path: 'scope',
  comments: [
    { id: 'oc1', output: 'scope.md', line: 3, text: 'too vague', createdAt: '2026-12-28T10:00:00Z', updatedAt: '2026-12-28T10:00:00Z' },
    { id: 'oc2', output: 'summary', line: 1, text: 'ok', createdAt: '2026-12-28T10:00:00Z', updatedAt: '2026-12-28T10:00:00Z' },
  ],
  overall: 'Mostly fine.',
  viewed: ['scope.md'],
  ...overrides,
});

describe('output-view-reducer comments', () => {
  it('opens with no review, then takes the node\'s review: comments, overall and the viewed mark', () => {
    const state = reducer.reduce(ready(), { type: 'review', review: review() });
    expect(state).toMatchObject({ overall: 'Mostly fine.', viewed: true, reviewLoaded: true });
    expect(state === null ? [] : [...commentsByLine(state).keys()]).toEqual([3]);
  });

  it('ignores another node\'s review', () => {
    const state = ready();
    expect(reducer.reduce(state, { type: 'review', review: review({ path: 'plan' }) })).toBe(state);
  });

  it('starts a comment only on a gutter anchor of an md or summary output', () => {
    const md = ready();
    expect(canComment(md, 1)).toBe(true);
    expect(reducer.reduce(md, { type: 'comment-line', line: 1 })?.commentLine).toBe(1);
    expect(reducer.reduce(md, { type: 'comment-line', line: 99 })?.commentLine).toBeNull();
    expect(canComment(ready('json'), 1)).toBe(false);
  });
});
