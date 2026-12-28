import { describe, expect, it } from 'vitest';
import { file, hunk, prReview } from '../../browser/state/review-fixtures.test-support.js';
import type { Pipeline } from '@limnos/engine';
import { FixList, FixListMarkdown, FixLocator, FixRejected, StepFixLocator, pipelineFixSteps, where } from './fix-list.js';

const AT = '2026-12-28T10:00:00.000Z';
const locator = new FixLocator(prReview());

describe('FixLocator', () => {
  it('takes the steps of the symbol, by name or id', () => {
    expect(locator.steps({ file: 'src/orders/orders.service.ts', symbol: 'OrdersService.create' })).toEqual([{ path: 'build/02-b/implement', label: 'build:02/implement' }]);
    expect(locator.steps({ file: 'src/orders/orders.service.ts', symbol: 'src/orders/orders.service.ts#OrdersService.priceFor' })).toEqual([{ path: 'build/01-a/implement', label: 'build:01/implement' }]);
  });

  it('falls back to the hunk around the line, then the file', () => {
    const review = prReview({ files: [file('a.ts', { steps: ['build/01-a/implement', 'build/02-b/implement'], hunks: [{ ...hunk(['build/02-b/implement']), newStart: 10, newLines: 3 }] })] });
    const located = new FixLocator(review);
    expect(located.steps({ file: 'a.ts', line: 11 }).map(s => s.path)).toEqual(['build/02-b/implement']);
    expect(located.steps({ file: 'a.ts', line: 40 }).map(s => s.path)).toEqual(['build/01-a/implement', 'build/02-b/implement']);
    expect(located.steps({ file: 'nope.ts' })).toEqual([]);
    expect(located.steps({})).toEqual([]);
  });
});

const OWNER = { pr: 'backend:2', repo: 'backend' };

describe('FixList', () => {
  it('stamps every fix with its PR, so a fix saved under an older id (or none) reads as this PR\'s', () => {
    const { fix } = new FixList({ pr: 'backend', repo: 'backend' }, []).add({ problem: 'p', fix: 'f', priority: 'must' }, locator, AT);
    const { pr: _pr, ...older } = fix;
    expect(new FixList(OWNER, [fix, { ...older, id: 'f2' } as typeof fix]).fixes.map(f => [f.id, f.pr, f.repo])).toEqual([['f1', 'backend:2', 'backend'], ['f2', 'backend:2', 'backend']]);
  });

  it('refuses a fix it already has: same location and problem, case and spacing aside', () => {
    const draft = { file: 'a.ts', line: 3, problem: 'It skips the discount', fix: 'Apply it', priority: 'must' as const };
    const { list } = new FixList(OWNER, []).add(draft, locator, AT);
    expect(() => list.add({ ...draft, problem: '  it skips  the discount ', fix: 'Other words' }, locator, AT)).toThrow(new FixRejected('that is already fix #1'));
    expect(list.add({ ...draft, line: 4 }, locator, AT).list.fixes).toHaveLength(2);
    expect(list.add({ ...draft, problem: 'Another problem' }, locator, AT).list.fixes).toHaveLength(2);
  });

  it('adds fixes with fresh ids and steps, trimmed', () => {
    const first = new FixList(OWNER, []).add({ file: 'src/orders/orders.service.ts', symbol: 'OrdersService.create', problem: ' broken ', fix: 'mend', priority: 'must' }, locator, AT);
    expect(first.fix).toEqual({
      id: 'f1', pr: 'backend:2', repo: 'backend', file: 'src/orders/orders.service.ts', symbol: 'OrdersService.create', problem: 'broken', fix: 'mend', priority: 'must',
      steps: [{ path: 'build/02-b/implement', label: 'build:02/implement' }], createdAt: AT, updatedAt: AT,
    });
    const second = first.list.add({ problem: 'p', fix: 'f', priority: 'nice' }, locator, AT);
    expect(second.fix.id).toBe('f2');
    expect(second.list.remove('f2').add({ problem: 'p', fix: 'f', priority: 'nice' }, locator, AT).fix.id).toBe('f3');
  });

  it('refuses a draft without a problem, a fix or a valid priority', () => {
    const list = new FixList(OWNER, []);
    expect(() => list.add({ problem: ' ', fix: 'f', priority: 'must' }, locator, AT)).toThrow(FixRejected);
    expect(() => list.add({ problem: 'p', fix: '', priority: 'must' }, locator, AT)).toThrow(FixRejected);
    expect(() => list.add({ problem: 'p', fix: 'f', priority: 'urgent' as 'must' }, locator, AT)).toThrow(FixRejected);
    expect(() => list.add({ problem: 'p', fix: 'f', priority: 'must', line: 0 }, locator, AT)).toThrow(FixRejected);
  });

  it('updates fields, clears location with null, and finds the steps again when the location moved', () => {
    const { list } = new FixList(OWNER, []).add({ file: 'src/orders/orders.service.ts', symbol: 'OrdersService.create', problem: 'p', fix: 'f', priority: 'must' }, locator, AT);
    const edited = list.update('f1', { fix: 'better', priority: 'nice' }, locator, 'later');
    expect(edited.fix).toMatchObject({ fix: 'better', priority: 'nice', updatedAt: 'later', createdAt: AT, steps: [{ path: 'build/02-b/implement' }] });
    const moved = edited.list.update('f1', { symbol: null }, locator, 'later');
    expect(moved.fix.symbol).toBeUndefined();
    expect(moved.fix.steps.map(s => s.path)).toEqual(['build/01-a/implement', 'build/02-b/implement']);
    expect(() => list.update('f9', {}, locator, AT)).toThrow(FixRejected);
    expect(() => list.remove('f9')).toThrow(FixRejected);
  });
});

describe('FixListMarkdown', () => {
  it('renders musts first, numbered as in the list, with where, problem, fix and step', () => {
    const one = new FixList(OWNER, []).add({ problem: 'Style nit', fix: 'Rename x', priority: 'nice' }, locator, AT);
    const two = one.list.add({ file: 'src/orders/orders.service.ts', line: 22, symbol: 'OrdersService.create', problem: 'Breaks\ninvoices', fix: 'Call apply()', priority: 'must' }, locator, AT);
    expect(new FixListMarkdown().render({ runId: 'r1', title: 'backend · 2. API', fixes: two.list.fixes, done: true })).toBe([
      '# Fixes: backend · 2. API (run r1)',
      '',
      'The review is finished. Make these fixes in the code of this PR.',
      '',
      '## Must fix',
      '',
      '### 2. `src/orders/orders.service.ts:22` · `OrdersService.create`',
      '',
      '- Problem: Breaks invoices',
      '- Fix: Call apply()',
      '- Made by: `build:02/implement` (`build/02-b/implement`)',
      '',
      '## Nice to have',
      '',
      '### 1. Whole PR',
      '',
      '- Problem: Style nit',
      '- Fix: Rename x',
      '',
    ].join('\n'));
  });

  it('says so when there are no fixes', () => {
    expect(new FixListMarkdown().render({ runId: 'r1', title: 'backend', fixes: [], done: false })).toContain('No fixes were logged.');
  });

  it('renders a run\'s lists with one section per PR, titled with its repo and slice, in the run\'s PR order', () => {
    const one = new FixList({ pr: 'backend:1', repo: 'backend' }, []).add({ file: 'a.ts', problem: 'One', fix: 'Fix one', priority: 'must' }, locator, AT).list;
    const two = new FixList({ pr: 'backend:2', repo: 'backend' }, []).add({ problem: 'Two', fix: 'Fix two', priority: 'nice' }, locator, AT).list;
    const markdown = new FixListMarkdown().renderRun({
      runId: 'r1',
      prs: [
        { title: 'backend · 1. Data model', fixes: one.fixes, done: true },
        { title: 'backend · 2. API', fixes: two.fixes, done: false },
        { title: 'web', fixes: [], done: false },
      ],
    });
    expect(markdown).toContain('2 fixes from the review of 2 PRs.');
    expect(markdown).toContain('Not finished yet: the review of backend · 2. API, web.');
    expect(markdown.indexOf('## PR backend · 1. Data model')).toBeGreaterThan(0);
    expect(markdown.indexOf('## PR backend · 2. API')).toBeGreaterThan(markdown.indexOf('## PR backend · 1. Data model'));
    expect(markdown).not.toContain('## PR web');
    expect(markdown).toContain('#### 1. `a.ts`');
  });
});

describe('pipeline fixes', () => {
  const change = { target: 'context/implement.md', step: 'build', diff: '--- a/context/implement.md\n+++ b/context/implement.md\n@@ -1 +1,2 @@\n Implement.\n+Add tests.' };
  const draft = { kind: 'pipeline' as const, pipeline: change, file: 'ignored.ts', problem: 'No tests were asked for', fix: 'Ask for tests', priority: 'must' as const };

  it('keeps the change, drops a location and ties no node', () => {
    const { fix } = new FixList(OWNER, []).add(draft, locator, AT);
    expect(fix).toMatchObject({ kind: 'pipeline', pipeline: { ...change, diff: `${change.diff}\n` }, steps: [] });
    expect(fix.file).toBeUndefined();
  });

  it('refuses one without a target, step or diff, or with a target outside the folder', () => {
    const list = new FixList(OWNER, []);
    expect(() => list.add({ ...draft, pipeline: { ...change, diff: ' ' } }, locator, AT)).toThrow(/needs its target file/);
    expect(() => list.add({ ...draft, pipeline: { ...change, target: '../x.md' } }, locator, AT)).toThrow(/inside the pipeline folder/);
  });

  it('edits its change; a code fix has none to edit', () => {
    const { list, fix } = new FixList(OWNER, []).add(draft, locator, AT);
    expect(list.update(fix.id, { pipeline: { step: 'plan' } }, locator, AT).fix.pipeline).toMatchObject({ step: 'plan', target: change.target });
    const code = list.add({ problem: 'p', fix: 'f', priority: 'nice' }, locator, AT);
    expect(() => code.list.update(code.fix.id, { pipeline: { step: 'plan' } }, locator, AT)).toThrow(/code fix/);
  });

  it('renders them in their own section of fixes.md, apart from the code fixes', () => {
    const one = new FixList(OWNER, []).add({ problem: 'Code', fix: 'Fix code', priority: 'must' }, locator, AT).list;
    const both = one.add(draft, locator, AT).list;
    const markdown = new FixListMarkdown().render({ runId: 'r1', title: 'backend', fixes: both.fixes, done: true });
    expect(markdown).toContain('## Pipeline fixes');
    expect(markdown).toContain('### 2. `context/implement.md` · step `build` (must)');
    expect(markdown.indexOf('## Must fix')).toBeLessThan(markdown.indexOf('## Pipeline fixes'));
    expect(markdown.split('## Pipeline fixes')[0]).not.toContain('No tests were asked for');
  });
});

describe('step fixes', () => {
  const node = { path: 'build/02-api/implement', label: 'build:02/implement' };
  const pipeline = { steps: [{ id: 'scope', kind: 'agent' }, { id: 'build', kind: 'stack', steps: [{ id: 'implement', kind: 'agent' }] }] } as unknown as Pipeline;
  const owner = { pr: '', repo: '' };

  it('ties an output fix to the node and a pipeline fix to the step it changes', () => {
    const locator = new StepFixLocator(node, pipeline);
    const { list, fix } = new FixList(owner, []).add({ output: 'summary', line: 3, problem: 'Vague', fix: 'Name the files', priority: 'must' }, locator, 'now');
    expect(fix).toMatchObject({ output: 'summary', line: 3, steps: [node] });
    const change = { target: 'pipeline.yaml', step: 'implement', diff: '--- a/pipeline.yaml\n+++ b/pipeline.yaml\n' };
    expect(list.add({ kind: 'pipeline', pipeline: change, problem: 'p', fix: 'f', priority: 'nice' }, locator, 'now').fix.steps).toEqual([{ path: 'build', label: 'build' }]);
    expect(pipelineFixSteps(pipeline, { ...change, step: 'nope' })).toEqual([]);
    expect(where(fix)).toBe('output `summary:3`');
  });

  it('renders step sections before the PR sections in the run markdown', () => {
    const fix = { id: 'f1', pr: '', repo: '', output: 'plan', problem: 'p', fix: 'f', priority: 'must', steps: [node], createdAt: '', updatedAt: '' } as const;
    const markdown = new FixListMarkdown().renderRun({ runId: 'r', steps: [{ title: 'scope', fixes: [fix], done: false }], prs: [{ title: 'backend', fixes: [{ ...fix, output: undefined, pr: 'backend', repo: 'backend' } as never], done: true }] });
    expect(markdown).toContain('2 fixes from the review of 1 step and 1 PR.');
    expect(markdown).toContain('Not finished yet: the review of step scope.');
    expect(markdown.indexOf('## Step scope')).toBeLessThan(markdown.indexOf('## PR backend'));
  });
});
