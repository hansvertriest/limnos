import { describe, expect, it } from 'vitest';
import { HashCodec, pageKey } from './ui-router';
import type { Route } from './ui-router';

const codec = new HashCodec();

describe('ui-router hash codec', () => {
  it('round-trips every screen, node paths and tabs included', () => {
    const routes: Route[] = [
      { screen: 'runs' },
      { screen: 'runs', pipeline: 'feature-from-scope' },
      { screen: 'run', runId: '20261225-0812-4b8' },
      { screen: 'run', runId: '20261225-0812-4b8', node: 'build/02-auth-api/implement', tab: 'tx' },
      { screen: 'rerun', runId: '20261225-0812-4b8', from: 'build:02', mode: 'patch' },
      { screen: 'new' },
      { screen: 'new', pipeline: 'pipelines/a.yaml' },
      { screen: 'validate', path: 'pipelines/a.yaml' },
    ];
    for (const route of routes) {
      expect(codec.parse(codec.format(route))).toEqual(route);
    }
  });

  it('reads an empty or unknown hash as the runs list', () => {
    expect(codec.parse('')).toEqual({ screen: 'runs' });
    expect(codec.parse('#/nonsense')).toEqual({ screen: 'runs' });
    expect(codec.parse('#/run/x/rerun?mode=bogus')).toEqual({ screen: 'rerun', runId: 'x' });
  });
});

describe('ui-router page key', () => {
  it('stays the same when only the node or tab changes on one run', () => {
    expect(pageKey({ screen: 'run', runId: 'a', node: 'plan', tab: 'tx' })).toBe(pageKey({ screen: 'run', runId: 'a' }));
    expect(pageKey({ screen: 'runs', pipeline: 'p' })).toBe(pageKey({ screen: 'runs' }));
  });

  it('changes with the screen or the run', () => {
    expect(pageKey({ screen: 'run', runId: 'a' })).not.toBe(pageKey({ screen: 'run', runId: 'b' }));
    expect(pageKey({ screen: 'run', runId: 'a' })).not.toBe(pageKey({ screen: 'rerun', runId: 'a' }));
    expect(pageKey({ screen: 'runs' })).not.toBe(pageKey({ screen: 'new' }));
  });
});
