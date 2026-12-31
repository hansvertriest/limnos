import { describe, expect, it } from 'vitest';
import type { RunSummary } from '@limnos/ui/browser-kit';
import { BANNER_MS, IGNITE_HOLD_MS, IGNITE_MS, IGNITE_QUEUE_MS, NotchFold } from './notch-fold';
import type { NotchAction, NotchModel } from './notch-fold';
import { event, iso, node, NOW, stackView, summary, view } from './notch-fixtures.test-support';

const fold = new NotchFold();

function apply(...actions: NotchAction[]): NotchModel {
  return actions.reduce((model, action) => fold.reduce(model, action), fold.initial());
}

function list(runs: RunSummary[], at = NOW): NotchAction {
  return { type: 'runs-list', runs, at };
}

function frame(runId: string, f: Extract<NotchAction, { type: 'run-frame' }>['frame'], at = NOW): NotchAction {
  return { type: 'run-frame', runId, frame: f, at };
}

describe('notch-fold', () => {
  it('maps the activity as on the homepage', () => {
    expect(fold.project(fold.initial(), NOW).activity).toBe('smoulder');
    expect(fold.project(apply(list([])), NOW).activity).toBe('dormant');
    expect(fold.project(apply(list([summary('a', { status: 'succeeded' })])), NOW).activity).toBe('smoulder');
    expect(fold.project(apply(list([summary('a')])), NOW).activity).toBe('erupt');
    const offline = apply(list([summary('a')]), { type: 'online-changed', online: false });
    expect(fold.project(offline, NOW)).toMatchObject({ online: false, activity: 'cold' });
  });

  it('banks the fire to smoulder when every run in it is paused', () => {
    const state = fold.project(apply(list([summary('a', { status: 'paused' }), summary('b', { status: 'paused' })])), NOW);
    expect(state.activity).toBe('smoulder');
    expect(state.runs.map(r => [r.id, r.status])).toEqual([['a', 'paused'], ['b', 'paused']]);
  });

  it('shows 3 runs in the fire, newest first, and counts the rest as +n', () => {
    const runs = ['a', 'b', 'c', 'd', 'e'].map((id, i) => summary(id, { startedAt: iso(NOW - (10 - i) * 60_000), status: i === 1 ? 'paused' : 'running' }));
    const model = apply(list([...runs, summary('old', { status: 'succeeded' })]));
    const state = fold.project(model, NOW);
    expect(state.runs.map(r => r.id)).toEqual(['e', 'd', 'c']);
    expect(state.overflow).toBe(2);
    expect(fold.followed(model)).toEqual(['e', 'd', 'c']);
  });

  it('folds frames through the run-view reducer: steps, progress, commits, stamp and warnings', () => {
    const model = apply(
      list([summary('a', { parent: 'p', mode: 'patch' })]),
      frame('a', {
        type: 'snapshot', seq: 4, view: view('a', [
          node('triage', 0, { status: 'reused', commits: { app: 'aaaaaaaaaa' } }),
          node('fix', 1, { status: 'running' }),
          node('test', 2),
          node('lint', 3),
        ], {}, { parent: 'p', mode: 'patch', stepWarnings: [{ path: 'fix', message: 'w' }] }),
      }),
      frame('a', event('a', NOW - 5000, { type: 'Committed', path: 'fix', repo: 'app', branch: 'limnos/a/run', sha: 'e41b07d9999' })),
      frame('a', event('a', NOW - 4000, { type: 'StepFinished', path: 'fix', durationMs: 10, outputs: {}, costUsd: 0.19 })),
    );
    const [run] = fold.project(model, NOW).runs;
    expect(run).toMatchObject({ mode: 'patch', commits: 1, sha: 'e41b07d', warnings: 1, costUsd: 0.19, current: 2 });
    expect(run?.steps.map(s => s.status)).toEqual(['reused', 'done', 'pending', 'pending']);
    expect(run?.progress).toBe(0.5);
  });

  it('counts a stack by the share of its slices done, and never drops when the stack expands', () => {
    const one = apply(list([summary('a')]), frame('a', { type: 'snapshot', seq: 1, view: stackView('a', ['succeeded', 'running', 'pending']) }));
    const state = fold.project(one, NOW).runs[0];
    expect(state?.stack).toEqual({
      step: 'build', current: 1,
      slices: [{ label: '01-schema', status: 'done' }, { label: '02-auth-api', status: 'running' }, { label: '03-ui', status: 'pending' }],
    });
    expect(state?.progress).toBeCloseTo((3 + 1 / 3) / 6);
    // A fourth slice appears: the share would drop to 1/4, the progress holds.
    const before = state?.progress ?? 0;
    const grown = fold.reduce(one, frame('a', event('a', NOW, { type: 'StepStarted', path: 'build/04-docs/implement', kind: 'agent' })));
    expect(fold.project(grown, NOW).runs[0]?.progress).toBeCloseTo(before);
    expect(fold.project(grown, NOW).runs[0]?.stack?.slices).toHaveLength(4);
  });

  it('stops counting at `to`: later steps are skipped', () => {
    const model = apply(list([summary('a')]), frame('a', {
      type: 'snapshot', seq: 1, view: view('a', [node('survey', 0, { status: 'succeeded' }), node('write', 1, { status: 'running' }), node('publish', 2)], {}, { to: 'write' }),
    }));
    const run = fold.project(model, NOW).runs[0];
    expect(run?.steps.map(s => s.status)).toEqual(['done', 'running', 'skipped']);
    expect(run?.progress).toBe(0.5);
  });

  it('tickers the newest agent message across runs, with its age', () => {
    const model = apply(
      list([summary('a'), summary('b', { startedAt: iso(NOW - 30_000) })]),
      frame('a', { type: 'snapshot', seq: 1, view: view('a', [node('plan', 0, { status: 'running' })]) }),
      frame('b', { type: 'snapshot', seq: 1, view: view('b', [node('fix', 0, { status: 'running' })]) }),
      frame('a', event('a', NOW - 9000, { type: 'Message', path: 'plan', role: 'tool', text: 'Read src/auth/session.ts' })),
      frame('b', event('b', NOW - 3000, { type: 'Message', path: 'fix', role: 'assistant', text: '\n  Edit   src/auth/api.ts\nmore' })),
    );
    const state = fold.project(model, NOW);
    expect(state.ticker).toEqual({ kind: 'message', runId: 'b', doc: null, pipeline: 'scope-to-pr', text: 'Edit src/auth/api.ts', ageMs: 3000 });
    expect(state.runs.find(r => r.id === 'a')?.messages).toBe(1);
  });

  it('says a run this server does not own has no messages', () => {
    const model = apply(list([summary('a')]), frame('a', { type: 'snapshot', seq: 0, view: view('a', [node('fix', 0, { status: 'running' })], { owned: false }) }));
    expect(fold.project(model, NOW).ticker).toEqual({ kind: 'foreign' });
    const owned = apply(list([summary('a')]), frame('a', { type: 'snapshot', seq: 1, view: view('a', [node('fix', 0, { status: 'running' })]) }));
    expect(fold.project(owned, NOW).ticker).toEqual({ kind: 'waiting' });
    expect(fold.project(apply(list([])), NOW).ticker).toEqual({ kind: 'idle' });
  });

  it('keeps a just-ended run for its FORGED banner, then lets it leave the fire', () => {
    const started = apply(list([summary('a')]), frame('a', { type: 'snapshot', seq: 1, view: view('a', [node('pr', 0, { status: 'running' })]) }));
    const ended = fold.reduce(started, frame('a', event('a', NOW, { type: 'RunFinished', durationMs: 1000, costUsd: 2.31 })));
    const state = fold.project(ended, NOW + 1000);
    expect(state.runs).toEqual([]);
    expect(state.banner).toMatchObject({ kind: 'forged', ageMs: 1000, run: { id: 'a', costUsd: 2.31, progress: 1 } });
    expect(fold.project(ended, NOW + BANNER_MS + 1).banner).toBeNull();
    // A later list prunes it.
    const later = fold.reduce(ended, list([summary('a', { status: 'succeeded' })], NOW + BANNER_MS + 1));
    expect(later.views).toEqual({});
  });

  it('banners CRACKED with the failed step when the list sees the run fail first', () => {
    const started = apply(list([summary('b')]), frame('b', {
      type: 'snapshot', seq: 1, view: view('b', [node('triage', 0, { status: 'succeeded' }), node('lint', 1, { status: 'failed' })]),
    }));
    const failed = fold.reduce(started, list([summary('b', { status: 'failed', costUsd: 0.41 })], NOW));
    expect(fold.project(failed, NOW + 10).banner).toMatchObject({ kind: 'cracked', failedAt: 'lint', run: { costUsd: 0.41 } });
    // Its topic closing doesn't drop the banner.
    expect(fold.project(fold.reduce(failed, { type: 'run-closed', runId: 'b' }), NOW + 10).banner).not.toBeNull();
  });

  it('does not banner runs that had ended before the notch saw them', () => {
    expect(fold.project(apply(list([summary('x', { status: 'failed' })])), NOW).banner).toBeNull();
  });

  it("sums today's cost over runs started on today's local date and lists recent runs newest first", () => {
    const today = new Date(2026, 11, 30, 0, 30).getTime();
    const yesterday = new Date(2026, 11, 29, 23, 30).getTime();
    const model = apply(list([
      summary('a', { status: 'succeeded', costUsd: 1.5, startedAt: iso(today), durationMs: 60_000 }),
      summary('b', { status: 'failed', costUsd: 0.25, startedAt: iso(today + 3_600_000), durationMs: 1000 }),
      summary('c', { status: 'running', costUsd: 0.1 }),
      summary('y', { status: 'succeeded', costUsd: 9, startedAt: iso(yesterday) }),
    ]));
    const state = fold.project(model, NOW);
    expect(state.todayCostUsd).toBeCloseTo(1.85);
    expect(state.recent.map(r => [r.id, r.ok])).toEqual([['b', false], ['a', true], ['y', true]]);
    expect(state.recent[0]?.agoMs).toBe(NOW - today - 3_600_000 - 1000);
  });

  it("counts a followed run's live cost in today's cost before the list catches up", () => {
    const model = apply(
      list([summary('a', { costUsd: 0 })]),
      frame('a', { type: 'snapshot', seq: 1, view: view('a', [node('fix', 0, { status: 'running' })]) }),
      frame('a', event('a', NOW, { type: 'StepFinished', path: 'fix', durationMs: 10, outputs: {}, costUsd: 0.04 })),
    );
    const state = fold.project(model, NOW);
    expect(state.runs[0]?.costUsd).toBeCloseTo(0.04);
    expect(state.todayCostUsd).toBeCloseTo(0.04);
  });

  it('projects a run without a snapshot yet from its summary', () => {
    const state = fold.project(apply(list([summary('a', { costUsd: 0.3, stepWarnings: 2 })])), NOW);
    expect(state.runs[0]).toMatchObject({ id: 'a', steps: [], progress: 0, costUsd: 0.3, warnings: 2, elapsedMs: 60_000 });
  });

  it('names each run by its scoping doc from the list: in the fire, in the ticker, in the banner and in the recent runs', () => {
    const model = apply(
      list([summary('a', { scopingDoc: 'checkout-v2' }), summary('r', { status: 'succeeded', scopingDoc: 'Auth Plan', startedAt: iso(NOW - 600_000) })]),
      frame('a', { type: 'snapshot', seq: 1, view: view('a', [node('plan', 0, { status: 'running' })]) }),
      frame('a', event('a', NOW - 1000, { type: 'Message', path: 'plan', role: 'assistant', text: 'Planning' })),
    );
    const state = fold.project(model, NOW);
    expect(state.runs[0]).toMatchObject({ doc: 'checkout-v2', pipeline: 'scope-to-pr' });
    expect(state.ticker).toMatchObject({ kind: 'message', doc: 'checkout-v2', pipeline: 'scope-to-pr' });
    expect(state.recent[0]).toMatchObject({ id: 'r', doc: 'Auth Plan' });
    const ended = fold.reduce(model, frame('a', event('a', NOW, { type: 'RunFinished', durationMs: 1000, costUsd: 1 })));
    expect(fold.project(ended, NOW + 10).banner?.run.doc).toBe('checkout-v2');
  });

  it('leaves the doc out for a run without a file input, before and after its snapshot', () => {
    const before = apply(list([summary('a'), summary('r', { status: 'failed' })]));
    expect(fold.project(before, NOW).runs[0]?.doc).toBeNull();
    expect(fold.project(before, NOW).recent[0]?.doc).toBeNull();
    const after = fold.reduce(before, frame('a', { type: 'snapshot', seq: 1, view: view('a', [node('fix', 0, { status: 'running' })]) }));
    expect(fold.project(after, NOW).runs[0]?.doc).toBeNull();
  });

  describe('ignite', () => {
    const fresh = (id: string, at: number, overrides: Partial<RunSummary> = {}): RunSummary => summary(id, { startedAt: iso(at), ...overrides });

    it('does not ignite the runs already in the fire when the notch connects', () => {
      const model = apply(list([summary('a'), summary('b', { status: 'paused' })]));
      expect(fold.project(model, NOW).ignites).toEqual([]);
    });

    it('ignites a run that newly appears in the fire, with its doc, pipeline and start, until its name hold is over', () => {
      const model = apply(list([summary('a')]), list([summary('a'), fresh('n', NOW, { scopingDoc: 'checkout-v2', pipeline: 'forge-std' })], NOW));
      expect(fold.project(model, NOW + 500).ignites).toEqual([
        { runId: 'n', doc: 'checkout-v2', pipeline: 'forge-std', startedAt: iso(NOW), ageMs: 500, queued: false },
      ]);
      expect(fold.project(model, NOW + IGNITE_MS + IGNITE_HOLD_MS + 1).ignites).toEqual([]);
      // Seen again in a later list, it doesn't ignite twice.
      const again = fold.reduce(model, list([summary('a'), fresh('n', NOW)], NOW + 100));
      expect(fold.project(again, NOW + 200).ignites.map(i => i.ageMs)).toEqual([200]);
    });

    it('ignites from the first list after an empty one, but not a stale run found after a reconnect', () => {
      expect(fold.project(apply(list([]), list([fresh('n', NOW)], NOW)), NOW).ignites.map(i => i.runId)).toEqual(['n']);
      expect(fold.project(apply(list([]), list([fresh('old', NOW - 120_000)], NOW)), NOW).ignites).toEqual([]);
      expect(fold.project(apply(list([]), list([fresh('done', NOW, { status: 'succeeded' })], NOW)), NOW).ignites).toEqual([]);
    });

    it('queues a back-to-back start until the flare before it is 60 % along, skipping its wind-up', () => {
      const model = apply(list([]), list([fresh('a', NOW)], NOW), list([fresh('a', NOW), fresh('b', NOW + 300)], NOW + 300));
      const ignites = fold.project(model, NOW + 600).ignites;
      expect(ignites.map(i => [i.runId, i.ageMs, i.queued])).toEqual([['a', 600, false], ['b', 600 - IGNITE_QUEUE_MS, true]]);
      // A start after the queue point plays in full.
      const late = fold.reduce(model, list([fresh('a', NOW), fresh('b', NOW + 300), fresh('c', NOW + 4000)], NOW + 4000));
      expect(fold.project(late, NOW + 4000).ignites.at(-1)).toMatchObject({ runId: 'c', ageMs: 0, queued: false });
      // Two runs in one list queue one after the other.
      const both = apply(list([]), list([fresh('x', NOW), fresh('y', NOW + 1)], NOW));
      expect(fold.project(both, NOW).ignites.map(i => [i.runId, i.ageMs])).toEqual([['x', 0], ['y', -IGNITE_QUEUE_MS]]);
    });

    it('ignites a 4th run; the fire still shows 3 and counts the oldest as +1', () => {
      const three = ['a', 'b', 'c'].map((id, i) => summary(id, { startedAt: iso(NOW - (5 - i) * 60_000) }));
      const model = apply(list(three), list([...three, fresh('d', NOW)], NOW));
      const state = fold.project(model, NOW + 100);
      expect(state.ignites.map(i => i.runId)).toEqual(['d']);
      expect(state.runs.map(r => r.id)).toEqual(['d', 'c', 'b']);
      expect(state.overflow).toBe(1);
    });

    it('lets a run that ends during its flare finish the flare, then shows its banner for the full time', () => {
      const started = apply(list([]), list([fresh('a', NOW)], NOW), frame('a', { type: 'snapshot', seq: 1, view: view('a', [node('only', 0, { status: 'running' })]) }, NOW));
      const ended = fold.reduce(started, frame('a', event('a', NOW + 500, { type: 'RunFinished', durationMs: 500, costUsd: 0.1 }), NOW + 500));
      const during = fold.project(ended, NOW + 1000);
      expect(during.ignites.map(i => i.runId)).toEqual(['a']);
      expect(during.banner).toBeNull();
      const after = fold.project(ended, NOW + IGNITE_MS + 100);
      expect(after.ignites).toEqual([]);
      expect(after.banner).toMatchObject({ kind: 'forged', ageMs: 100 });
      expect(fold.project(ended, NOW + IGNITE_MS + BANNER_MS).banner).not.toBeNull();
    });
  });
});
