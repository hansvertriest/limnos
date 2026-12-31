import { describe, expect, it } from 'vitest';
import {
  baseFallbackNote, baseToggle, checksView, continueSubject, noChangesReason, outputsProgress, overviewProgress, plural, prChecks, prCounts, prLine, prName, prState, prTitle,
  reviewButtonLabel, reviewSummary, stepGroups, stepOutputName, summaryParts,
} from './review-presentation';
import { reviewFix, runFixes, runReview, stepList, stepNode, stepOutput, summary } from '../state/review-fixtures.test-support';

describe('review-presentation', () => {
  it('words counts in the right number', () => {
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(0, 'file')).toBe('0 files');
    expect(plural(2, 'fix', 'fixes')).toBe('2 fixes');
    expect(prCounts(summary({ files: 1, additions: 3, deletions: 1, counts: undefined }))).toBe('1 file +3 −1');
    expect(prCounts(summary({ files: 0 }))).toBe('no changes');
  });

  it('names a PR by its place in the stack and shows its checks state', () => {
    const slice = summary({ id: 'backend:2', slice: { index: 2, key: '02-api', id: 'api', title: 'Auth API' } });
    expect(prName(slice, 3)).toBe('PR 2 of 3 · Auth API');
    expect(prName(summary({ slice: { index: 1, key: '01-a', id: 'a' } }), 1)).toBe('PR 1 of 1 · a');
    expect(prName(summary(), 1)).toBe('whole run');
    expect(prState(summary()).label).toBe('checks ready');
    expect(prState(summary({ checks: { status: 'indexing' } })).kind).toBe('indexing');
    expect(prState(summary({ checks: { status: 'unsupported' } })).label).toBe('plain diff');
  });

  it('shows indexing progress and the plain-diff fallbacks', () => {
    expect(checksView('backend', { status: 'indexing', progress: { phase: 'base', done: 412, total: 690 } }))
      .toMatchObject({ kind: 'indexing', text: 'Indexing backend: 412 / 690 files. The plain diff is usable meanwhile.' });
    expect(checksView('backend', { status: 'indexing' }).fraction).toBeUndefined();
    expect(checksView('docs', { status: 'unsupported' }).kind).toBe('plain');
    expect(checksView('docs', { status: 'failed', message: 'oops' }).text).toContain('(oops)');
  });

  it('sums the strip over repos with changes', () => {
    const parts = summaryParts(reviewSummary(runReview([
      summary(),
      summary({ repo: 'frontend', counts: undefined, checks: { status: 'indexing' } }),
      summary({ repo: 'docs', files: 0 }),
    ])));
    expect(parts).toEqual(['2 PRs', '3 changed symbols in backend and frontend', '2 need a look', '1 change no test reaches', 'checks are indexing']);
    expect(summaryParts(reviewSummary(runReview([summary({ files: 0 })])))).toEqual(['this run changed no code']);
    expect(summaryParts(reviewSummary(runReview([summary({ counts: undefined, checks: { status: 'unsupported' } })]))))
      .toEqual(['1 PR', '2 changed files in backend (+10 −4)']);
  });

  it('labels the review action by what the run has to review', () => {
    const changed = reviewSummary(runReview([summary()]));
    const unchanged = reviewSummary(runReview([summary({ files: 0 })]));
    expect(reviewButtonLabel('succeeded', true, changed)).toBe('Review changes ▸');
    expect(reviewButtonLabel('succeeded', true, null)).toBe('Review changes ▸');
    expect(reviewButtonLabel('failed', true, unchanged)).toBe('Review outputs ▸');
    expect(reviewButtonLabel('paused', false, null)).toBe('Review outputs ▸');
    expect(reviewButtonLabel('running', false, null)).toBe('Review so far ▸');
    expect(reviewButtonLabel('running', true, unchanged)).toBe('Review so far ▸');
  });

  it('says why a PR has no changes', () => {
    expect(noChangesReason(summary({ files: 0, commits: 0 }))).toContain('no step committed');
    expect(noChangesReason(summary({ files: 0, partial: true }))).toContain('Nothing is committed');
    // Against the parent, nothing changed is no news about commits: the code is the parent's.
    const parent = (label: string, partial = false) => summary({ files: 0, commits: 0, partial, resolvedBase: { asked: 'parent', used: 'parent', sha: 'p', label } });
    expect(noChangesReason(parent('vs patch branch'))).toBe("No change against the patch branch: this PR's code is the same as the patch branch's.");
    expect(noChangesReason(parent('vs parent run', true))).toBe("No change against the parent run: this PR's code is the same as the parent run's so far.");
  });

  it('names a step output by its step, and inside a stack by its slice and sub-step', () => {
    expect(stepOutputName('scope', 'scope.md')).toBe('scope › scope.md');
    expect(stepOutputName('build/02-auth-api/implement', 'summary')).toBe('build › 02 auth-api › implement › summary');
  });

  it('lists the Steps group in run order, slices nested, each output with its type, viewed tick and the fix counts', () => {
    const [, build] = stepList().entries;
    const scope = stepNode('scope', { outputs: [stepOutput('scope.md', { viewed: true }), stepOutput('summary'), stepOutput('plan', { type: 'slices' })], fixes: 1 });
    const rows = stepGroups(stepList({ entries: build === undefined ? [scope] : [scope, build] }));
    expect(rows.map(row => row.type === 'output' ? `${row.nested ? '  ' : ''}${row.badge} ${row.name}${row.viewed ? ' ✓' : ''}` : `${row.type} ${row.label}${'fixes' in row ? ` ${row.fixes}` : ''}`)).toEqual([
      'node scope 1',
      'md scope.md ✓',
      'sum summary',
      'slices plan',
      'stack build',
      'slice 01 a 2',
      '  sum implement › summary',
      'slice 02 b 0',
      '  sum implement › summary',
    ]);
    expect(rows.filter(row => row.type === 'output').map(row => row.badgeClass)).toEqual(['md', 'md', 'sl', 'md', 'md']);
  });

  it('greys the outputs of a step that didn\'t run, and strikes through only a missing output of one that did', () => {
    const report = stepNode('report', { status: 'pending', outputs: [stepOutput('report', { exists: false })] });
    const failed = stepNode('check', { status: 'failed', outputs: [stepOutput('summary', { exists: false })] });
    const rows = stepGroups(stepList({ entries: [report, failed] })).filter(row => row.type === 'output');
    expect(rows.map(row => row.type === 'output' && [row.path, row.exists, row.ran])).toEqual([['report', false, false], ['check', false, true]]);
  });

  it('shows the size of an output too large to show instead of a viewed tick', () => {
    const big = stepOutput('dump.md', { size: 1_300_000, tooLarge: { bytes: 1_300_000, limit: 1024 * 1024 } });
    const rows = stepGroups(stepList({ entries: [stepNode('scope', { outputs: [stepOutput('scope.md'), big] })] })).filter(row => row.type === 'output');
    expect(rows.map(row => row.type === 'output' && [row.output, row.tooLarge, row.size])).toEqual([['scope.md', false, undefined], ['dump.md', true, '1.3 MB']]);
  });

  it('counts the outputs viewed of those present, apart from the reviewed badge', () => {
    expect(outputsProgress(stepList())).toBe('outputs 1/4 viewed');
  });

  describe('the review base', () => {
    const offered = (mode: 'patch' | 'reforge', shown: 'run' | 'parent' = 'parent') =>
      runReview([], { base: { offered: true, default: mode === 'patch' ? 'parent' : 'run', shown, parent: { id: 'p', mode } } });

    it('shows no toggle when the run offers no parent base', () => {
      expect(baseToggle(runReview(), ['main'])).toBeNull();
    });

    it('labels a patch parent "vs patch branch" and the run base by its ref, marking the base shown', () => {
      expect(baseToggle(offered('patch'), ['main', 'main'])).toEqual([
        { base: 'parent', label: 'vs patch branch', on: true },
        { base: 'run', label: 'vs main', on: false },
      ]);
    });

    it('labels a reforge parent "vs parent run"', () => {
      expect(baseToggle(offered('reforge', 'run'), ['develop'])?.map(o => [o.label, o.on])).toEqual([['vs parent run', false], ['vs develop', true]]);
    });

    it('says "vs run base" when the repos start from different refs, or none are known yet', () => {
      expect(baseToggle(offered('patch'), ['main', 'develop'])?.[1]?.label).toBe('vs run base');
      expect(baseToggle(offered('patch'), [])?.[1]?.label).toBe('vs run base');
    });

    it('notes why a PR fell back to the run base', () => {
      const fell = (fallback: 'new-slice' | 'new-repo' | 'parent-gone') => summary({ resolvedBase: { asked: 'parent', used: 'run', sha: 'b', label: 'vs main', fallback } });
      expect(baseFallbackNote(summary())).toBeUndefined();
      expect(baseFallbackNote(fell('new-slice'))).toBe('new in this run: vs main');
      expect(baseFallbackNote(fell('new-repo'))).toBe('new in this run: vs main');
      expect(baseFallbackNote(fell('parent-gone'))).toBe("parent's commit is gone: vs main");
      const conflict = summary({ resolvedBase: { asked: 'parent', used: 'parent', sha: 'p', label: 'vs patch branch', fallback: 'parent-conflict' } });
      expect(baseFallbackNote(conflict)).toBe("couldn't replay the parent's slice: vs parent's slice tip");
    });
  });

  it('says a PR in a phone\'s top bar: the fallback, then the checks still indexing, then its place', () => {
    const slice = { index: 2, key: '02-api', id: 'api', title: 'Auth API' };
    const pr = summary({ id: 'backend:2', slice });
    expect(prTitle(pr)).toBe('2 · Auth API');
    expect(prTitle(summary())).toBe('backend');
    expect(prLine(pr, 3)).toEqual({ text: 'backend · PR 2 of 3', hot: false });
    expect(prLine(summary({ checks: { status: 'unsupported' } }), 1)).toEqual({ text: 'whole run · plain diff', hot: false });
    const indexing = summary({ slice, checks: { status: 'indexing', progress: { phase: 'base', done: 42, total: 118 } } });
    expect(prLine(indexing, 3)).toEqual({ text: 'checks indexing, 42 of 118 files', hot: true });
    expect(prLine(summary({ checks: { status: 'indexing' } }), 1).text).toBe('checks indexing');
    const fallback = { asked: 'parent', used: 'run', sha: 'b'.repeat(40), label: 'vs main', fallback: 'new-slice' } as const;
    expect(prLine({ ...indexing, resolvedBase: fallback }, 3)).toEqual({ text: 'new in this run: vs main', hot: true });
    expect(prLine(summary({ files: 0 }), 1)).toEqual({ text: 'backend · no changes', hot: false });
    expect(prChecks(summary())).toEqual({ kind: 'look', label: '2 need a look' });
    expect(prChecks(summary({ checks: { status: 'indexing' } })).label).toBe('indexing');
  });

  it('counts how far a review is, and says nothing of the PRs until the fixes are in', () => {
    const review = runReview([summary({ id: 'a:1' }), summary({ id: 'a:2' }), summary({ id: 'b', files: 0 })]);
    expect(overviewProgress(review, stepList(), undefined)).toEqual({
      prs: [{ pr: 'a:1' }, { pr: 'a:2' }, { pr: 'b' }], finished: undefined, total: 2, outputs: { viewed: 1, present: 4 },
    });
    // A PR the fixes don't name has none and isn't finished; one without changes doesn't count.
    const known = overviewProgress(review, null, runFixes({ 'a:1': { fixes: [reviewFix('f1')], done: true }, 'b': { fixes: [], done: true } }));
    expect(known.prs).toEqual([{ pr: 'a:1', fixes: 1, finished: true }, { pr: 'a:2', fixes: 0, finished: false }, { pr: 'b', fixes: 0, finished: true }]);
    expect(known).toMatchObject({ finished: 1, total: 2, outputs: { viewed: 0, present: 0 } });
  });

  it('continues with the first unfinished PR with changes, then the first output to view', () => {
    const review = runReview([summary({ id: 'n', files: 0 }), summary({ id: 'a:1' }), summary({ id: 'a:2' })]);
    const done = { fixes: [], done: true };
    expect(continueSubject(review, stepList(), undefined)).toBeUndefined();
    expect(continueSubject(review, stepList(), runFixes({}))).toEqual({ kind: 'pr', pr: 'a:1' });
    expect(continueSubject(review, stepList(), runFixes({ 'a:1': done }))).toEqual({ kind: 'pr', pr: 'a:2' });
    const reviewed = runFixes({ 'a:1': done, 'a:2': done });
    expect(continueSubject(review, stepList(), reviewed)).toEqual({ kind: 'step', path: 'scope', output: 'summary' });
    // One too large to show, or never written, can't be viewed; the PRs that failed to load don't hold the outputs back.
    const odd = stepList({ entries: [stepNode('dump', { outputs: [stepOutput('dump', { tooLarge: { bytes: 2e6, limit: 1e6 } }), stepOutput('gone', { exists: false }), stepOutput('log')] })] });
    expect(continueSubject(null, odd, undefined)).toEqual({ kind: 'step', path: 'dump', output: 'log' });
    expect(continueSubject(review, stepList({ entries: [] }), reviewed)).toBeUndefined();
  });
});
