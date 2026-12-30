import { describe, expect, it } from 'vitest';
import { NotchFold } from './notch-fold';
import { NOW, summary } from './notch-fixtures.test-support';
import { notchStillKey } from './notch-view-state';

describe('notchStillKey', () => {
  const fold = new NotchFold();
  const model = fold.reduce(fold.initial(), { type: 'runs-list', runs: [summary('a'), summary('b', { status: 'succeeded', durationMs: 1000 })], at: NOW });

  it('stays the same when only the clock moves', () => {
    expect(notchStillKey(fold.project(model, NOW + 500))).toBe(notchStillKey(fold.project(model, NOW + 1000)));
  });

  it('changes when what the notch shows changes', () => {
    const cost = fold.reduce(model, { type: 'runs-list', runs: [summary('a', { costUsd: 0.5 })], at: NOW });
    expect(notchStillKey(fold.project(cost, NOW))).not.toBe(notchStillKey(fold.project(model, NOW)));
  });
});
