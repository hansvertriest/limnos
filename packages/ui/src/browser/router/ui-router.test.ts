import { describe, expect, it } from 'vitest';
import { HashCodec, pageKey } from './ui-router';
import type { Route } from './ui-router';

const codec = new HashCodec();

describe('ui-router hash codec', () => {
  it('round-trips every screen, node paths and tabs included', () => {
    const routes: Route[] = [
      { screen: 'home' },
      { screen: 'runs' },
      { screen: 'runs', pipeline: 'feature-from-scope' },
      { screen: 'run', runId: '20261225-0812-4b8' },
      { screen: 'run', runId: '20261225-0812-4b8', node: 'build/02-auth-api/implement', tab: 'tx' },
      { screen: 'rerun', runId: '20261225-0812-4b8', from: 'build:02', mode: 'patch' },
      { screen: 'rerun', runId: 'x', from: 'build:01', fixes: 'backend' },
      { screen: 'review', runId: '20261225-0812-4b8' },
      { screen: 'run', runId: 'checkout-v2-20261230-1412-a3f', node: 'build/02-auth-api/implement', tab: 'tx' },
      { screen: 'review', runId: 'release-2026-20261230-1412-a3f', subject: 'backend:2' },
      { screen: 'review', runId: '20261225-0812-4b8', subject: 'backend:2', view: 'classic' },
      { screen: 'review', runId: 'x', subject: '~steps/build/02-auth-api/implement', output: 'summary' },
      { screen: 'review', runId: 'x', subject: 'backend:2', base: 'parent' },
      { screen: 'review', runId: 'x', base: 'run' },
      { screen: 'new' },
      { screen: 'new', pipeline: 'pipelines/a.yaml' },
      { screen: 'validate', path: 'pipelines/a.yaml' },
    ];
    for (const route of routes) {
      expect(codec.parse(codec.format(route))).toEqual(route);
    }
  });

  it('reads only `run` or `parent` as a review base; anything else is the server\'s default', () => {
    expect(codec.parse('#/run/x/review?base=parent')).toEqual({ screen: 'review', runId: 'x', base: 'parent' });
    expect(codec.parse('#/run/x/review?base=main')).toEqual({ screen: 'review', runId: 'x' });
    expect(codec.format({ screen: 'review', runId: 'x' })).toBe('#/run/x/review');
  });

  it('still reads the review link of before, `pr=`, as the subject', () => {
    expect(codec.parse('#/run/x/review?pr=backend%3A2&view=classic')).toEqual({ screen: 'review', runId: 'x', subject: 'backend:2', view: 'classic' });
  });

  it('reads an empty or unknown hash as home, and #/runs as the runs list', () => {
    expect(codec.parse('')).toEqual({ screen: 'home' });
    expect(codec.parse('#/')).toEqual({ screen: 'home' });
    expect(codec.parse('#/nonsense')).toEqual({ screen: 'home' });
    expect(codec.parse('#/runs')).toEqual({ screen: 'runs' });
    expect(codec.format({ screen: 'home' })).toBe('#/');
    expect(codec.parse('#/run/x/rerun?mode=bogus')).toEqual({ screen: 'rerun', runId: 'x' });
  });
});

describe('ui-router page key', () => {
  it('stays the same when only the node or tab changes on one run', () => {
    expect(pageKey({ screen: 'run', runId: 'a', node: 'plan', tab: 'tx' })).toBe(pageKey({ screen: 'run', runId: 'a' }));
    expect(pageKey({ screen: 'runs', pipeline: 'p' })).toBe(pageKey({ screen: 'runs' }));
    expect(pageKey({ screen: 'review', runId: 'a', subject: 'web' })).toBe(pageKey({ screen: 'review', runId: 'a' }));
  });

  it('changes with the screen or the run', () => {
    expect(pageKey({ screen: 'run', runId: 'a' })).not.toBe(pageKey({ screen: 'run', runId: 'b' }));
    expect(pageKey({ screen: 'run', runId: 'a' })).not.toBe(pageKey({ screen: 'rerun', runId: 'a' }));
    expect(pageKey({ screen: 'runs' })).not.toBe(pageKey({ screen: 'new' }));
    expect(pageKey({ screen: 'review', runId: 'a' })).not.toBe(pageKey({ screen: 'review', runId: 'b' }));
    expect(pageKey({ screen: 'review', runId: 'a' })).not.toBe(pageKey({ screen: 'run', runId: 'a' }));
  });
});
