import type { BuddyView, PrReview, PrSummary, ReviewFile, ReviewFix, ReviewHunk, ReviewSymbol, RunFixes, RunReview, StepOutputEntry, StepReviewList, StepReviewNode } from '../../contract/ui-api-contract.js';

/** Test data: a backend PR made by two slices of a build step. */
export function summary(overrides: { readonly [K in keyof PrSummary]?: PrSummary[K] | undefined } = {}): PrSummary {
  const base: PrSummary = {
    id: 'backend', repo: 'backend', base: 'main', baseSha: 'b'.repeat(40), headBranch: 'limnos/r/build/02', headSha: 'h'.repeat(40), partial: false,
    commits: 2, files: 2, additions: 10, deletions: 4, steps: ['build/01-a/implement', 'build/02-b/implement'],
    checks: { status: 'ready' },
    resolvedBase: { asked: 'run', used: 'run', sha: 'b'.repeat(40), label: 'vs main' },
    counts: { symbols: { added: 1, modified: 1, removed: 1 }, brokenReferences: 1, signatureChanges: 0, moduleDependencies: 1, affectedRoutes: 0, untested: 1, needsLook: 2 },
  };
  // `counts: undefined` drops the counts (checks not in yet).
  return Object.fromEntries(Object.entries({ ...base, id: overrides.repo ?? base.id, ...overrides }).filter(([, value]) => value !== undefined)) as unknown as PrSummary;
}

export function hunk(steps: string[], text = 'x'): ReviewHunk {
  return {
    header: '@@ -1,1 +1,2 @@', oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, steps,
    lines: [{ t: ' ', text: 'keep', o: 1, n: 1 }, { t: '+', text, n: 2 }],
  };
}

export function symbol(id: string, overrides: Partial<ReviewSymbol> = {}): ReviewSymbol {
  return {
    id, name: id.split('#')[1] ?? id, kind: 'method', module: 'src/orders', status: 'modified', range: [1, 2],
    hunks: [], steps: ['build/01-a/implement'], findings: [], ...overrides,
  };
}

export function file(path: string, overrides: Partial<ReviewFile> = {}): ReviewFile {
  return {
    path, status: 'modified', binary: false, additions: 1, deletions: 0, steps: ['build/01-a/implement'],
    hunks: [hunk(['build/01-a/implement'])], symbols: [], ...overrides,
  };
}

export function prReview(overrides: Partial<PrReview> = {}): PrReview {
  return {
    runId: 'r', runStatus: 'succeeded', summary: summary(),
    steps: [
      { path: 'build/01-a/implement', label: 'build:01/implement', kind: 'agent', status: 'succeeded', sliceTitle: 'Entity', commits: ['c1'] },
      { path: 'build/02-b/implement', label: 'build:02/implement', kind: 'agent', status: 'succeeded', commits: ['c2'] },
    ],
    commits: [{ sha: 'c1', subject: 'one', step: 'build/01-a/implement' }, { sha: 'c2', subject: 'two', step: 'build/02-b/implement' }],
    files: [
      file('src/orders/orders.service.ts', {
        steps: ['build/01-a/implement', 'build/02-b/implement'],
        symbols: [
          symbol('src/orders/orders.service.ts#OrdersService.create', { range: [20, 30], steps: ['build/02-b/implement'] }),
          symbol('src/orders/orders.service.ts#OrdersService.priceFor', {
            range: [5, 9], status: 'removed',
            findings: [{ kind: 'broken-reference', severity: 'warn', callers: [{ id: 'src/invoice.ts#total', name: 'total', file: 'src/invoice.ts', line: 41 }] }],
          }),
        ],
      }),
      file('README.md', { steps: [] }),
    ],
    findings: [{ kind: 'module-cycle', severity: 'warn', modules: ['orders', 'discount'] }],
    ...overrides,
  };
}

export function runReview(prs: PrSummary[] = [summary()], overrides: Partial<RunReview> = {}): RunReview {
  return { runId: 'r', base: { offered: false, default: 'run', shown: 'run' }, runStatus: 'succeeded', partial: false, prs, ...overrides };
}

/** Test data: an idle buddy of the backend PR with no entries. */
export function buddyView(overrides: Partial<BuddyView> = {}): BuddyView {
  return { runId: 'r', subject: { kind: 'pr', pr: 'backend', id: 'backend' }, pr: 'backend', repo: 'backend', title: 'backend', status: 'idle', entries: [], fixes: [], done: false, comments: 0, ...overrides };
}

export function reviewFix(id: string, overrides: Partial<ReviewFix> = {}): ReviewFix {
  return {
    id, pr: 'backend', repo: 'backend', file: 'src/orders/orders.service.ts', problem: 'Rounds twice', fix: 'Round once', priority: 'must',
    steps: [{ path: 'build/01-a/implement', label: 'build:01/implement' }], createdAt: '2026-12-28T10:00:00Z', updatedAt: '2026-12-28T10:00:00Z',
    ...overrides,
  };
}

/** Test data: one output of a step, present and not yet viewed. */
export function stepOutput(name: string, overrides: Partial<StepOutputEntry> = {}): StepOutputEntry {
  return { name, type: name === 'summary' ? 'summary' : 'md', exists: true, hash: 'a'.repeat(64), size: 10, viewed: false, comments: 0, ...overrides };
}

/** Test data: a finished agent node with its summary. */
export function stepNode(path: string, overrides: Partial<StepReviewNode> = {}): StepReviewNode {
  return { type: 'node', path, label: path, kind: 'agent', status: 'succeeded', outputs: [stepOutput('summary')], fixes: 0, ...overrides };
}

/** Test data: a scope step with two outputs, then a build stack of two slices with an implement step each. */
export function stepList(overrides: Partial<StepReviewList> = {}): StepReviewList {
  return {
    runId: 'r',
    entries: [
      stepNode('scope', { outputs: [stepOutput('scope.md', { viewed: true }), stepOutput('summary')], fixes: 1 }),
      {
        type: 'stack', path: 'build', label: 'build', status: 'succeeded',
        slices: [
          { key: '01-a', label: 'build:01', title: 'Entity', nodes: [stepNode('build/01-a/implement', { label: 'build:01/implement', fixes: 2 })] },
          { key: '02-b', label: 'build:02', nodes: [stepNode('build/02-b/implement', { label: 'build:02/implement' })] },
        ],
      },
    ],
    progress: { viewed: 1, present: 4 },
    ...overrides,
  };
}

/** Test data: a run's fix lists, per PR id. */
export function runFixes(prs: Readonly<Record<string, { readonly fixes: readonly ReviewFix[]; readonly done: boolean }>>, overrides: Partial<RunFixes> = {}): RunFixes {
  return { runId: 'r', markdown: '', steps: [], prs: Object.entries(prs).map(([pr, list]) => ({ pr, repo: pr, title: pr, started: true, ...list })), ...overrides };
}
