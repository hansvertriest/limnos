/**
 * @mechanic review-presentation
 * @responsibility Decide how a run's PR review is shown: the change list's groups, finding and check wording, the summary strip, the runs list badge.
 * @hides Grouping a PR's files and symbols by file, by the step that made them or by dyffle module; which findings make a symbol need a look; the words and tone of every finding and checks state; the fingerprint a viewed mark is tied to.
 * @interface Pure functions over ui-api-contract review shapes: changeGroups, findingView, repoFindingView, checksView, reviewSummary, reviewBadge, fileFingerprint, plural, prCounts, changeListCounts, prIntro, echoesFile, …
 * @dependsOn ui-api-contract
 * @rejected Deciding this inside the review components: the summary strip, the runs list and the review screen word the same counts, and only pure functions are tested without a browser.
 */
import type {
  PrReview, PrSummary, ReviewChecks, ReviewFile, ReviewFinding, ReviewRepoFinding, ReviewSymbol, ReviewSymbolRef, RunReview,
} from '../../contract/ui-api-contract';

/** `1 fix`, `2 fixes`, `0 files`: a count with its noun in the right number (`many` defaults to `one` + s). */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** How the change list is grouped: by file (the default), by the step that made a change, or by dyffle module (the map). */
export type Grouping = 'file' | 'step' | 'map';

export const GROUPINGS: readonly { readonly id: Grouping; readonly label: string }[] = [
  { id: 'file', label: 'by file' },
  { id: 'step', label: 'by step' },
  { id: 'map', label: 'map' },
];

/** A file in the change list with the symbols listed under it (only those of the group). */
export interface FileEntry {
  readonly file: ReviewFile;
  readonly symbols: readonly ReviewSymbol[];
}

/** A group of the change list; `by file` has one group without a title. */
export interface ChangeGroup {
  readonly key: string;
  readonly title: string;
  readonly subtitle?: string;
  /** The step's storage path, for a `by step` group. */
  readonly step?: string;
  readonly files: readonly FileEntry[];
}

/** The change list of a PR in the chosen grouping. Symbols keep their file order (by line). */
export function changeGroups(pr: PrReview, grouping: Grouping): ChangeGroup[] {
  switch (grouping) {
    case 'file':
      return [{ key: 'files', title: '', files: pr.files.map(file => ({ file, symbols: sortedSymbols(file.symbols) })) }];
    case 'step':
      return stepGroups(pr);
    case 'map':
      return moduleGroups(pr);
  }
}

function stepGroups(pr: PrReview): ChangeGroup[] {
  const groups: ChangeGroup[] = pr.steps.map(step => ({
    key: step.path,
    title: step.label,
    ...step.sliceTitle !== undefined ? { subtitle: step.sliceTitle } : {},
    step: step.path,
    files: pr.files
      .filter(file => file.steps.includes(step.path))
      .map(file => ({ file, symbols: sortedSymbols(file.symbols.filter(symbol => symbol.steps.includes(step.path))) })),
  }));
  const known = new Set(pr.steps.map(step => step.path));
  const stray = pr.files.filter(file => !file.steps.some(path => known.has(path)));
  if (stray.length > 0) {
    groups.push({ key: '(none)', title: 'no step recorded', subtitle: 'commits the run did not record', files: stray.map(file => ({ file, symbols: sortedSymbols(file.symbols) })) });
  }
  return groups.filter(group => group.files.length > 0);
}

function moduleGroups(pr: PrReview): ChangeGroup[] {
  const byModule = new Map<string, Map<string, ReviewSymbol[]>>();
  const add = (module: string, file: ReviewFile, symbols: readonly ReviewSymbol[]): void => {
    const files = byModule.get(module) ?? new Map<string, ReviewSymbol[]>();
    byModule.set(module, files);
    files.set(file.path, [...files.get(file.path) ?? [], ...symbols]);
  };
  for (const file of pr.files) {
    if (file.symbols.length === 0) {
      add(folderOf(file.path), file, []);
      continue;
    }
    for (const symbol of file.symbols) {
      add(symbol.module, file, [symbol]);
    }
  }
  const files = new Map(pr.files.map(file => [file.path, file]));
  return [...byModule.keys()].sort().map(module => ({
    key: module,
    title: module,
    files: [...byModule.get(module)?.entries() ?? []].map(([path, symbols]) => ({ file: files.get(path) as ReviewFile, symbols: sortedSymbols(symbols) })),
  }));
}

function sortedSymbols(symbols: readonly ReviewSymbol[]): ReviewSymbol[] {
  return [...symbols].sort((a, b) => a.range[0] - b.range[0] || (a.parent === undefined ? -1 : 0) - (b.parent === undefined ? -1 : 0));
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '.' : path.slice(0, slash);
}

/** The symbols of the change list in the order shown, each once: what prev / next walk. */
export function symbolOrder(groups: readonly ChangeGroup[]): ReviewSymbol[] {
  const seen = new Set<string>();
  const order: ReviewSymbol[] = [];
  for (const group of groups) {
    for (const entry of group.files) {
      for (const symbol of entry.symbols) {
        if (!seen.has(symbol.id)) {
          seen.add(symbol.id);
          order.push(symbol);
        }
      }
    }
  }
  return order;
}

/** A symbol's mark in the list: `warn` needs a look, `untested` no test reaches it. */
export function symbolMark(symbol: ReviewSymbol): 'warn' | 'untested' | null {
  if (symbol.findings.some(f => f.kind === 'broken-reference' || (f.kind === 'signature' && f.severity === 'warn'))) {
    return 'warn';
  }
  return symbol.findings.some(f => f.kind === 'untested') ? 'untested' : null;
}

/** The one-letter status mark (A, M, R) used before a symbol or file. */
export function statusLetter(status: ReviewSymbol['status'] | ReviewFile['status']): string {
  switch (status) {
    case 'added':
      return 'A';
    case 'modified':
      return 'M';
    case 'removed':
      return 'R';
    case 'renamed':
      return 'MV';
  }
}

/** How a finding reads: a short label, a sentence and the symbols it names. */
export interface FindingView {
  readonly tone: 'warn' | 'ok' | 'info';
  readonly label: string;
  readonly text: string;
  readonly refs: readonly ReviewSymbolRef[];
}

export function findingView(finding: ReviewFinding): FindingView {
  switch (finding.kind) {
    case 'broken-reference':
      return {
        tone: 'warn',
        label: 'broken ref',
        text: `${plural(finding.callers.length, 'caller')} the run didn't change still ${finding.callers.length === 1 ? 'uses' : 'use'} it`
          + (finding.maybeRenamedTo !== undefined ? `; maybe renamed to ${finding.maybeRenamedTo}` : ''),
        refs: finding.callers,
      };
    case 'signature': {
      const change = finding.before !== undefined && finding.after !== undefined ? `${finding.before} → ${finding.after}` : 'the signature changed';
      const outside = finding.callersOutside.length;
      return {
        tone: finding.severity,
        label: 'signature',
        text: outside > 0
          ? `${change}; ${plural(outside, 'caller')} outside the run`
          : `${change}; ${finding.callersInRun.length > 0 ? 'every caller changed with it' : 'no callers'}`,
        refs: [...finding.callersOutside, ...finding.callersInRun],
      };
    }
    case 'route':
      return { tone: 'info', label: 'route', text: `reaches ${finding.route}`, refs: finding.via };
    case 'tests':
      return { tone: 'ok', label: 'tested', text: `reached by ${finding.testFiles.join(', ')}`, refs: [] };
    case 'untested':
      return { tone: 'warn', label: 'untested', text: 'no test reaches this change', refs: [] };
  }
}

export function repoFindingView(finding: ReviewRepoFinding): FindingView {
  switch (finding.kind) {
    case 'module-dependency':
      return {
        tone: 'info',
        label: 'new dependency',
        text: `${finding.from} → ${finding.to} (${finding.via === 'module-import' ? 'module import' : 'file import'}${finding.forwardRef === true ? ', forwardRef' : ''})`,
        refs: [],
      };
    case 'module-cycle':
      return { tone: 'warn', label: 'module cycle', text: [...finding.modules, finding.modules[0] ?? ''].join(' → '), refs: [] };
    case 'file-cycle':
      return { tone: 'warn', label: 'file cycle', text: [...finding.files, finding.files[0] ?? ''].join(' → '), refs: [] };
  }
}

/** How far dyffle's checks are, as the strip above the change list shows it. */
export interface ChecksView {
  readonly kind: 'ready' | 'indexing' | 'plain';
  readonly text: string;
  /** 0..1 while indexing, when dyffle reports file counts. */
  readonly fraction?: number;
}

export function checksView(repo: string, checks: ReviewChecks): ChecksView {
  switch (checks.status) {
    case 'ready':
      return { kind: 'ready', text: 'dyffle checks are in' };
    case 'unsupported':
      return { kind: 'plain', text: 'dyffle supports NestJS and Vue: showing the plain diff, without checks' };
    case 'failed':
      return { kind: 'plain', text: `dyffle couldn't analyse ${repo}${checks.message !== undefined ? ` (${checks.message})` : ''}: showing the plain diff, without checks` };
    case 'indexing': {
      const progress = checks.progress;
      const counted = progress?.done !== undefined && progress.total !== undefined && progress.total > 0;
      const files = counted ? `: ${progress.done ?? 0} / ${progress.total ?? 0} files` : '';
      const text = progress === undefined || progress.phase === 'queued'
        ? `Waiting to index ${repo}`
        : progress.phase === 'base' ? `Indexing ${repo}${files}` : `Analysing the change in ${repo}${files}`;
      return {
        kind: 'indexing',
        text: `${text}. The plain diff is usable meanwhile.`,
        ...counted ? { fraction: Math.min(1, (progress.done ?? 0) / (progress.total ?? 1)) } : {},
      };
    }
  }
}

/** What the run header's strip says about a run's PRs. */
export interface ReviewSummary {
  /** At least one repo has changes. */
  readonly changed: boolean;
  /** Repos with changes, in run order. */
  readonly repos: readonly string[];
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
  /** Changed symbols over the repos whose checks are in; undefined when none are. */
  readonly symbols?: number;
  readonly needsLook: number;
  readonly untested: number;
  /** Some repo is still being indexed. */
  readonly indexing: boolean;
  readonly partial: boolean;
}

export function reviewSummary(review: RunReview): ReviewSummary {
  const changed = review.prs.filter(pr => pr.files > 0);
  const counted = changed.filter(pr => pr.counts !== undefined);
  const sum = (pick: (pr: PrSummary) => number, prs: readonly PrSummary[] = changed): number => prs.reduce((total, pr) => total + pick(pr), 0);
  const symbols = (pr: PrSummary): number => (pr.counts?.symbols.added ?? 0) + (pr.counts?.symbols.modified ?? 0) + (pr.counts?.symbols.removed ?? 0);
  return {
    changed: changed.length > 0,
    repos: changed.map(pr => pr.repo),
    files: sum(pr => pr.files),
    additions: sum(pr => pr.additions),
    deletions: sum(pr => pr.deletions),
    ...counted.length > 0 ? { symbols: sum(symbols, counted) } : {},
    needsLook: sum(pr => pr.counts?.needsLook ?? 0, counted),
    untested: sum(pr => pr.counts?.untested ?? 0, counted),
    indexing: changed.some(pr => pr.checks.status === 'indexing'),
    partial: review.partial,
  };
}

/**
 * A symbol that only repeats its file's name (dyffle's file or module symbol, e.g. `orders.service` in
 * `src/orders/orders.service.ts`): the file row already says it, so the change list hides it.
 */
export function echoesFile(symbol: ReviewSymbol, file: ReviewFile): boolean {
  const base = file.path.slice(file.path.lastIndexOf('/') + 1);
  const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  return symbol.parent === undefined && [file.path, base, stem].includes(symbol.name);
}

/** A PR tab's counts: `no changes`, `1 file +3 −1`, or with checks `2 symbols · 1 ⚠`. */
export function prCounts(pr: PrSummary): string {
  if (pr.files === 0) {
    return 'no changes';
  }
  if (pr.counts === undefined) {
    return `${plural(pr.files, 'file')} +${pr.additions} −${pr.deletions}`;
  }
  const symbols = pr.counts.symbols.added + pr.counts.symbols.modified + pr.counts.symbols.removed;
  return `${plural(symbols, 'symbol')}${pr.counts.needsLook > 0 ? ` · ${pr.counts.needsLook} ⚠` : ''}`;
}

/** The change list's head: `1 file · 0 viewed`. */
export function changeListCounts(files: number, viewed: number): string {
  return `${plural(files, 'file')} · ${viewed} viewed`;
}

/** The PR pane's first line: `1 commit by 1 step, 2 files.` */
export function prIntro(pr: PrReview): string {
  return `${plural(pr.summary.commits, 'commit')} by ${plural(pr.steps.length, 'step')}, ${plural(pr.files.length, 'file')}.`;
}

/** The strip's sentence parts, e.g. `8 changed symbols in backend and frontend`, `2 need a look`. */
export function summaryParts(summary: ReviewSummary): string[] {
  if (!summary.changed) {
    return [summary.partial ? 'no code committed yet' : 'this run changed no code'];
  }
  const where = summary.repos.length === 1 ? summary.repos[0] ?? '' : `${summary.repos.slice(0, -1).join(', ')} and ${summary.repos.at(-1) ?? ''}`;
  const parts = [
    summary.symbols !== undefined
      ? `${plural(summary.symbols, 'changed symbol')} in ${where}`
      : `${plural(summary.files, 'changed file')} in ${where} (+${summary.additions} −${summary.deletions})`,
  ];
  if (summary.needsLook > 0) {
    parts.push(`${summary.needsLook} need${summary.needsLook === 1 ? 's' : ''} a look`);
  }
  if (summary.untested > 0) {
    parts.push(`${plural(summary.untested, 'change')} no test reaches`);
  }
  if (summary.indexing) {
    parts.push('checks are indexing');
  }
  return parts;
}

/** What the user has viewed of a run, as kept in localStorage: per repo the viewed and total files. */
export interface ReviewProgress {
  /** How many repos the run has changes in. */
  readonly repos: number;
  readonly files: Readonly<Record<string, { readonly viewed: number; readonly total: number }>>;
}

/** The runs list badge: nothing until the review was opened, then `in review`, then `reviewed`. */
export function reviewBadge(progress: ReviewProgress | null): { readonly word: string; readonly done: boolean } | null {
  if (progress === null) {
    return null;
  }
  const repos = Object.values(progress.files);
  const done = repos.length >= progress.repos && repos.every(repo => repo.viewed >= repo.total);
  if (done) {
    return { word: 'reviewed', done: true };
  }
  const viewed = repos.reduce((total, repo) => total + repo.viewed, 0);
  const total = repos.reduce((sum, repo) => sum + repo.total, 0);
  return { word: viewed > 0 ? `in review ${viewed}/${total}` : 'not reviewed', done: false };
}

/** A file's diff as a short hash: a viewed mark holds while it matches, so new commits on the file bring the dot back. */
export function fileFingerprint(file: ReviewFile): string {
  let hash = 5381;
  const feed = (text: string): void => {
    for (let i = 0; i < text.length; i += 1) {
      hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
    }
  };
  feed(file.path);
  for (const hunk of file.hunks) {
    feed(hunk.header);
    for (const line of hunk.lines) {
      feed(line.t);
      feed(line.text);
    }
  }
  return (hash >>> 0).toString(36);
}

/** A symbol's place, e.g. `orders.service.ts:61 · removed`. */
export function symbolWhere(symbol: ReviewSymbol): string {
  const file = symbol.id.split('#')[0] ?? '';
  return `${file.split('/').at(-1) ?? file}:${symbol.range[0]} · ${symbol.status}`;
}

/** The user form of a step that made a change (`build:02/implement`), or its storage path when the PR doesn't list it. */
export function stepLabel(pr: Pick<PrReview, 'steps'>, path: string): string {
  return pr.steps.find(step => step.path === path)?.label ?? path;
}

/** Why a PR has nothing to review. */
export function noChangesReason(summary: PrSummary): string {
  if (summary.partial) {
    return `Nothing is committed to ${summary.repo} yet. The review fills in as steps commit.`;
  }
  return summary.commits === 0
    ? `This run changed no code in ${summary.repo}: no step committed to it (a step with git: commit: none, or one that changed nothing).`
    : `The run's ${plural(summary.commits, 'commit')} in ${summary.repo} add up to no change against ${summary.base}.`;
}
