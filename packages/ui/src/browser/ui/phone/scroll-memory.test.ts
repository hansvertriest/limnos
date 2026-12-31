import { describe, expect, it } from 'vitest';
import type { Route } from '../../router/ui-router';
import { ScrollMemory } from './scroll-memory';

const runs: Route = { screen: 'runs' };
const run: Route = { screen: 'run', runId: 'a' };
const step: Route = { screen: 'run', runId: 'a', node: 'plan' };

describe('phone scroll memory', () => {
  it('opens a new level at the top and restores the page gone back to', () => {
    const memory = new ScrollMemory();
    expect(memory.enter(runs)).toBe(0);
    memory.remember(300);
    expect(memory.enter(run)).toBe(0);
    memory.remember(120);
    expect(memory.enter(step)).toBe(0);
    memory.remember(50);
    expect(memory.enter(run)).toBe(120);
    expect(memory.enter(runs)).toBe(300);
  });

  it('opens a level at the top again when it is opened again from above', () => {
    const memory = new ScrollMemory();
    memory.enter(run);
    memory.remember(120);
    expect(memory.enter(runs)).toBe(0);
    expect(memory.enter(run)).toBe(0);
  });

  it('knows a page that was never scrolled, so it may open elsewhere than at the top', () => {
    const memory = new ScrollMemory();
    memory.enter(run);
    memory.remember(120);
    expect(memory.untouched).toBe(false);
    memory.enter(step);
    expect(memory.untouched).toBe(true);
    memory.remember(0);
    memory.enter({ ...step, tab: 'logs' });
    expect(memory.untouched).toBe(false);
  });

  it('keeps its place for a tab on the same step, and between root screens', () => {
    const memory = new ScrollMemory();
    memory.enter(runs);
    memory.remember(80);
    expect(memory.enter({ screen: 'runs', pipeline: 'p' })).toBe(80);
    expect(memory.enter({ screen: 'home' })).toBe(0);
    expect(memory.enter(runs)).toBe(80);
  });
});
