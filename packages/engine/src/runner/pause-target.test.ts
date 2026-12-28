import { describe, expect, it } from 'vitest';
import type { Pipeline } from '../pipeline/pipeline.js';
import { pauseTarget } from './pause-target.js';

const pipeline = {
  name: 'demo',
  steps: [
    { id: 'plan', kind: 'agent' },
    { id: 'build', kind: 'stack' },
    { id: 'review', kind: 'command' },
  ],
} as unknown as Pick<Pipeline, 'name' | 'steps'>;

const slices = [{ id: 'db' }, { id: 'api' }, { id: 'ui' }];

function error(result: ReturnType<typeof pauseTarget.check>): string {
  return result.ok ? '' : result.errors.map(e => `${e.path} ${e.code}`).join(', ');
}

describe('pauseTarget.check', () => {
  it('gives the canonical user form of a step, a stack and a slice', () => {
    expect(pauseTarget.check('plan', pipeline)).toEqual({ ok: true, value: 'plan' });
    expect(pauseTarget.check('build', pipeline)).toEqual({ ok: true, value: 'build' });
    expect(pauseTarget.check('build:3', pipeline)).toEqual({ ok: true, value: 'build:03' });
    expect(pauseTarget.check('build:api', pipeline)).toEqual({ ok: true, value: 'build:api' });
  });

  it('refuses an unknown step, a slice of a non-stack and a sub-step', () => {
    expect(error(pauseTarget.check('deploy', pipeline))).toBe('pauseAfter unknown-step');
    expect(error(pauseTarget.check('plan:2', pipeline))).toBe('pauseAfter invalid-step-path');
    expect(error(pauseTarget.check('build:2/impl', pipeline))).toBe('pauseAfter invalid-step-path');
    expect(error(pauseTarget.check('not a path', pipeline))).toBe('pauseAfter invalid-step-path');
  });

  it('refuses `to` itself and anything after it, but not a slice of the `to` stack', () => {
    expect(error(pauseTarget.check('build', pipeline, { to: 'build' }))).toBe('pauseAfter invalid-value');
    expect(error(pauseTarget.check('review', pipeline, { to: 'build' }))).toBe('pauseAfter invalid-value');
    expect(pauseTarget.check('build:2', pipeline, { to: 'build' }).ok).toBe(true);
    expect(pauseTarget.check('plan', pipeline, { to: 'build' }).ok).toBe(true);
  });

  it('treats the last step as `to` when none is given: refused, and so is the last slice of a final stack once its list is known', () => {
    expect(error(pauseTarget.check('review', pipeline))).toBe('pauseAfter invalid-value');
    const last = pauseTarget.check('review', pipeline);
    expect(last.ok ? '' : last.errors[0]?.message).toContain('the last step (`review`)');
    expect(pauseTarget.check('build', pipeline).ok).toBe(true);
    const final = { name: 'demo', steps: pipeline.steps.slice(0, 2) } as unknown as Pick<Pipeline, 'name' | 'steps'>;
    const known = { stack: 'build', list: slices };
    expect(error(pauseTarget.check('build', final))).toBe('pauseAfter invalid-value');
    expect(error(pauseTarget.check('build:3', final, { from: { step: 'build' }, slices: known }))).toBe('pauseAfter invalid-value');
    expect(error(pauseTarget.check('build:ui', final, { from: { step: 'build' }, slices: known }))).toBe('pauseAfter invalid-value');
    expect(error(pauseTarget.check('build:3', pipeline, { to: 'build', slices: known }))).toBe('pauseAfter invalid-value');
    expect(pauseTarget.check('build:2', final, { slices: known }).ok).toBe(true);
    // An unknown list can't say which slice is last: accepted at creation.
    expect(pauseTarget.check('build:3', final).ok).toBe(true);
  });

  it('accepts a target at or after `from` and refuses one before it', () => {
    const from = { step: 'build', slice: { index: 2, total: 3, id: 'api' } };
    const known = { stack: 'build', list: slices };
    expect(error(pauseTarget.check('plan', pipeline, { from }))).toBe('pauseAfter invalid-value');
    expect(error(pauseTarget.check('build:db', pipeline, { from, slices: known }))).toBe('pauseAfter invalid-value');
    expect(pauseTarget.check('build:api', pipeline, { from, slices: known }).ok).toBe(true);
    expect(pauseTarget.check('build:3', pipeline, { from, slices: known }).ok).toBe(true);
    expect(pauseTarget.check('build', pipeline, { from, slices: known }).ok).toBe(true);
    expect(error(pauseTarget.check('build:9', pipeline, { from, slices: known }))).toBe('pauseAfter unknown-slice');
    expect(pauseTarget.check('build:9', pipeline, { from: { step: 'build' } }).ok).toBe(true);
  });
});

describe('pauseTarget.reached', () => {
  it('matches a step, a whole stack and a slice by index or id, never a sub-node', () => {
    expect(pauseTarget.reached('plan', 'plan')).toBe(true);
    expect(pauseTarget.reached('build', 'build')).toBe(true);
    expect(pauseTarget.reached('build', 'build/02-api')).toBe(false);
    expect(pauseTarget.reached('build:02', 'build/02-api')).toBe(true);
    expect(pauseTarget.reached('build:api', 'build/02-api')).toBe(true);
    expect(pauseTarget.reached('build:api', 'build/02-api/impl')).toBe(false);
    expect(pauseTarget.reached('build:api', 'build')).toBe(false);
    expect(pauseTarget.reached('build:01', 'build/02-api')).toBe(false);
    expect(pauseTarget.reached('plan', 'review')).toBe(false);
  });
});

describe('pauseTarget.locate and row', () => {
  it('locates a slice once the list is known', () => {
    expect(pauseTarget.locate('build:api', 'build', slices)).toBe('found');
    expect(pauseTarget.locate('build:7', 'build', slices)).toBe('missing');
    expect(pauseTarget.locate('build', 'build', slices)).toBe('elsewhere');
    expect(pauseTarget.locate('plan', 'build', slices)).toBe('elsewhere');
  });

  it('marks the step row, the last sub-node of a slice, or the stack row when its slices have no rows', () => {
    const rows = ['plan', 'build', 'build/01-db/impl', 'build/01-db/test', 'build/02-api/impl', 'review'];
    expect(pauseTarget.row('plan', rows)).toBe('plan');
    expect(pauseTarget.row('build', rows)).toBe('build');
    expect(pauseTarget.row('build:db', rows)).toBe('build/01-db/test');
    expect(pauseTarget.row('build:3', rows)).toBe('build');
  });
});
