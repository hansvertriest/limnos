import { describe, expect, it } from 'vitest';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { ExtraContextEntry } from '../run/extra-context.js';
import { extraContextTargeting as targeting } from './extra-context-targeting.js';

/** plan (agent) → slicer (agent) → build (stack: implement agent, test command) → review (agent) → lint (command). */
const pipeline = {
  steps: [
    { kind: 'agent', id: 'plan' },
    { kind: 'agent', id: 'slicer' },
    { kind: 'stack', id: 'build', foreach: { slices: { step: 'slicer', output: 'slices' } }, steps: [{ kind: 'agent', id: 'implement' }, { kind: 'command', id: 'test' }] },
    { kind: 'agent', id: 'review' },
    { kind: 'command', id: 'lint' },
  ],
} as unknown as Pick<Pipeline, 'steps'>;

const slices = { build: [{ id: 'auth-api', title: 'Auth API' }, { id: 'login-ui', title: 'Login UI' }] };
const order = targeting.order(pipeline, slices);

function text(note: string, target?: ExtraContextEntry['target']): ExtraContextEntry {
  return { kind: 'text', addedBy: 'r1', note, path: `/x/${note}.md`, ...target !== undefined ? { target } : {} };
}

describe('ExtraContextTargeting', () => {
  it('relates a target to a node by containment and run order', () => {
    const implement2 = { step: 'build', slice: 'login-ui', subStep: 'implement' };
    expect(targeting.relate({ step: 'build' }, implement2, order)).toBe('own');
    expect(targeting.relate({ step: 'build', slice: 'login-ui' }, implement2, order)).toBe('own');
    expect(targeting.relate(implement2, implement2, order)).toBe('own');
    expect(targeting.relate({ step: 'build', slice: 'auth-api' }, implement2, order)).toBe('earlier');
    expect(targeting.relate({ step: 'build', slice: 'auth-api', subStep: 'test' }, implement2, order)).toBe('earlier');
    expect(targeting.relate({ step: 'plan' }, implement2, order)).toBe('earlier');
    expect(targeting.relate({ step: 'review' }, implement2, order)).toBe('later');
    expect(targeting.relate({ step: 'build', slice: 'login-ui', subStep: 'test' }, implement2, order)).toBe('later');
    expect(targeting.relate({ step: 'build', slice: 'nope' }, implement2, order)).toBe('unknown');
    expect(targeting.relate({ step: 'gone' }, implement2, order)).toBe('unknown');
    expect(targeting.relate({ step: 'plan', slice: 'auth-api' }, { step: 'review' }, order)).toBe('unknown');
  });

  it('orders slices by the slice list, not by the order they are named in', () => {
    const reordered = targeting.order(pipeline, { build: [{ id: 'login-ui', title: 'Login UI' }, { id: 'auth-api', title: 'Auth API' }] });
    expect(targeting.relate({ step: 'build', slice: 'auth-api' }, { step: 'build', slice: 'login-ui', subStep: 'implement' }, reordered)).toBe('later');
  });

  it('accepts any slice of a stack whose list is unknown, but cannot order two of them', () => {
    const blind = targeting.order(pipeline);
    expect(targeting.relate({ step: 'build', slice: 'anything' }, { step: 'review' }, blind)).toBe('earlier');
    expect(targeting.relate({ step: 'build', slice: 'a' }, { step: 'build', slice: 'b', subStep: 'implement' }, blind)).toBe('unknown');
  });

  it('places a target against a point', () => {
    expect(targeting.place({ step: 'plan' }, { step: 'build' }, order)).toBe('before');
    expect(targeting.place({ step: 'build' }, { step: 'build', slice: 'login-ui' }, order)).toBe('contains');
    expect(targeting.place({ step: 'build', slice: 'auth-api' }, { step: 'build' }, order)).toBe('inside');
    expect(targeting.place({ step: 'build', slice: 'auth-api' }, { step: 'build', slice: 'login-ui' }, order)).toBe('before');
    expect(targeting.place({ step: 'review' }, { step: 'build' }, order)).toBe('after');
  });

  it('tells the kind of node a target names', () => {
    expect(order.kindOf({ step: 'lint' })).toBe('command');
    expect(order.kindOf({ step: 'build', slice: 'auth-api', subStep: 'test' })).toBe('command');
    expect(order.kindOf({ step: 'build', slice: 'auth-api', subStep: 'implement' })).toBe('agent');
    expect(order.kindOf({ step: 'build', slice: 'auth-api' })).toBe('group');
    expect(order.kindOf({ step: 'build' })).toBe('group');
    expect(order.kindOf({ step: 'nope' })).toBeUndefined();
  });

  it('selects run-wide, then own, then earlier entries, and leaves out later and unknown ones', () => {
    const entries = [
      text('slice-2', { step: 'build', slice: 'login-ui' }),
      text('slice-1', { step: 'build', slice: 'auth-api' }),
      text('plan', { step: 'plan' }),
      text('everyone'),
      text('review', { step: 'review' }),
      text('gone', { step: 'build', slice: 'gone' }),
    ];
    const chosen = targeting.select(entries, { step: 'build', slice: 'login-ui', subStep: 'implement' }, order);
    expect(chosen.map(c => [c.entry.path, c.relation, c.acrossSlices])).toEqual([
      ['/x/everyone.md', 'run-wide', false],
      ['/x/slice-2.md', 'own', false],
      ['/x/slice-1.md', 'earlier', true],
      ['/x/plan.md', 'earlier', false],
    ]);
    expect(chosen[2]?.slice?.title).toBe('Auth API');
    const first = targeting.select(entries, { step: 'build', slice: 'auth-api', subStep: 'implement' }, order);
    expect(first.map(c => c.entry.path)).toEqual(['/x/everyone.md', '/x/slice-1.md', '/x/plan.md']);
  });

  it('formats a target in user form with the slice id, and reads a node address from storage form', () => {
    expect(targeting.format({ step: 'build', slice: 'auth-api', subStep: 'implement' })).toBe('build:auth-api/implement');
    expect(targeting.format({ step: 'build' })).toBe('build');
    expect(targeting.addressOf('build/02-login-ui/implement')).toEqual({ step: 'build', slice: 'login-ui', subStep: 'implement' });
  });
});
