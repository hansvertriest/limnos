import { describe, expect, it } from 'vitest';
import {
  changeGroups, checksView, findingView, noChangesReason, repoFindingView, reviewBadge, reviewSummary, summaryParts, symbolMark, symbolOrder,
} from './review-presentation';
import { prReview, runReview, summary, symbol } from '../state/review-fixtures.test-support';

describe('review-presentation', () => {
  it('groups by file with symbols in line order', () => {
    const [group] = changeGroups(prReview(), 'file');
    expect(group?.files.map(f => f.file.path)).toEqual(['src/orders/orders.service.ts', 'README.md']);
    expect(group?.files[0]?.symbols.map(s => s.name)).toEqual(['OrdersService.priceFor', 'OrdersService.create']);
  });

  it('groups by step, each with only its own symbols, and collects files no step recorded', () => {
    const groups = changeGroups(prReview(), 'step');
    expect(groups.map(g => g.title)).toEqual(['build:01/implement', 'build:02/implement', 'no step recorded']);
    expect(groups[0]?.subtitle).toBe('Entity');
    expect(groups[1]?.files[0]?.symbols.map(s => s.name)).toEqual(['OrdersService.create']);
    expect(groups[2]?.files.map(f => f.file.path)).toEqual(['README.md']);
  });

  it('groups by module for the map, files without symbols under their folder', () => {
    const groups = changeGroups(prReview(), 'map');
    expect(groups.map(g => g.title)).toEqual(['.', 'src/orders']);
    expect(symbolOrder(groups).map(s => s.name)).toEqual(['OrdersService.priceFor', 'OrdersService.create']);
  });

  it('marks what needs a look and words findings', () => {
    expect(symbolMark(symbol('a#b', { findings: [{ kind: 'untested', severity: 'warn' }] }))).toBe('untested');
    expect(symbolMark(symbol('a#b', { findings: [{ kind: 'signature', severity: 'info', callersOutside: [], callersInRun: [] }] }))).toBeNull();
    const broken = findingView({ kind: 'broken-reference', severity: 'warn', callers: [{ id: 'x', name: 'x', file: 'x' }], maybeRenamedTo: 'y' });
    expect(broken).toMatchObject({ tone: 'warn', label: 'broken ref', text: "1 caller the run didn't change still uses it; maybe renamed to y" });
    expect(repoFindingView({ kind: 'module-cycle', severity: 'warn', modules: ['a', 'b'] }).text).toBe('a → b → a');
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
    expect(parts).toEqual(['3 changed symbols in backend and frontend', '2 need a look', '1 change no test reaches', 'checks are indexing']);
    expect(summaryParts(reviewSummary(runReview([summary({ files: 0 })])))).toEqual(['this run changed no code']);
    expect(summaryParts(reviewSummary(runReview([summary({ counts: undefined, checks: { status: 'unsupported' } })]))))
      .toEqual(['2 changed files in backend (+10 −4)']);
  });

  it('says why a PR has no changes', () => {
    expect(noChangesReason(summary({ files: 0, commits: 0 }))).toContain('no step committed');
    expect(noChangesReason(summary({ files: 0, partial: true }))).toContain('Nothing is committed');
  });

  it('badges a run from its local progress only', () => {
    expect(reviewBadge(null)).toBeNull();
    expect(reviewBadge({ repos: 2, files: { backend: { viewed: 3, total: 3 } } })?.word).toBe('in review 3/3');
    expect(reviewBadge({ repos: 1, files: { backend: { viewed: 3, total: 3 } } })).toEqual({ word: 'reviewed', done: true });
    expect(reviewBadge({ repos: 1, files: { backend: { viewed: 0, total: 3 } } })?.word).toBe('not reviewed');
  });
});
