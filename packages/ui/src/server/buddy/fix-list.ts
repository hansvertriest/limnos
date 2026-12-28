/**
 * @mechanic review-fix-list
 * @responsibility Own one review subject's fix list: add, edit and remove fixes, tie each fix to the steps it concerns, and render the list as `fixes.md`.
 * @hides Fix ids (`f1`, `f2`, … never reused), trimming and checking a draft, refusing a fix the list already has (same location and problem), finding the steps a fix concerns through the subject's locator (a code fix: the symbol's steps, else the hunk around the line, else the file's; an output fix: the node that wrote the output; a pipeline fix: the step whose instructions or prompt it changes), clearing location fields, and the markdown wording and order (musts first, then nice to haves, numbered as in the list; in the run's markdown a `## Step <user form>` section per step in run order, then a section per PR).
 * @interface FixList.add(draft) / update(id, patch) / remove(id) → the new list; FixListMarkdown.render(list) → markdown; renderRun(the run's lists by subject) → one markdown, a section per subject with its title.
 * @invariant Every fix names the steps it concerns, set here from the subject, never by the agent or the browser (r32).
 * @dependsOn ui-api-contract, review-subject
 * @rejected The agent naming the step itself: the review data already says which node made each line, and an agent can misread it.
 */
import type { FixDraft, FixPatch, FixStep, PipelineChange, PrReview, ReviewFix, ReviewHunk } from '../../contract/ui-api-contract.js';
import type { Pipeline } from '@limnos/engine';

/** A draft or patch the fix list refuses, with the reason. */
export class FixRejected extends Error {}

/** Finds the steps a fix concerns (Strategy: one per subject kind); the subject source gives the list its locator. */
export interface FixStepLocator {
  steps(fix: FixDraft): FixStep[];
}

/**
 * The step a pipeline fix changes, as the top-level step a rerun can start from: the step itself,
 * or the stack whose sub-step it is. Empty without the pipeline or for a step it doesn't have.
 */
export function pipelineFixSteps(pipeline: Pipeline | undefined, change: PipelineChange | undefined): FixStep[] {
  if (pipeline === undefined || change === undefined) {
    return [];
  }
  const step = pipeline.steps.find(s => s.id === change.step)
    ?? pipeline.steps.find(s => s.kind === 'stack' && s.steps.some(sub => sub.id === change.step));
  return step === undefined ? [] : [{ path: step.id, label: step.id }];
}

/**
 * Fixes as saved, with each pipeline fix that names no step tied to the step it changes: pipeline
 * fixes saved before they were tied (`steps: []`) would otherwise point a rerun at the first step.
 */
export function retiedFixes(fixes: readonly ReviewFix[], pipeline: Pipeline | undefined): ReviewFix[] {
  return fixes.map(fix => fix.pipeline !== undefined && fix.steps.length === 0
    ? { ...fix, steps: pipelineFixSteps(pipeline, fix.pipeline) }
    : fix);
}

/** Finds the steps a fix of one PR concerns: the nodes that made the code at its location, or the step a pipeline fix changes. */
export class FixLocator implements FixStepLocator {
  constructor(private readonly review: PrReview | undefined, private readonly pipeline?: Pipeline) {}

  public steps(location: FixDraft | { readonly file?: string; readonly symbol?: string; readonly line?: number }): FixStep[] {
    if ('pipeline' in location && location.pipeline !== undefined) {
      return pipelineFixSteps(this.pipeline, location.pipeline);
    }
    const review = this.review;
    if (review === undefined || location.file === undefined) {
      return [];
    }
    const file = review.files.find(f => f.path === location.file || f.oldPath === location.file);
    if (file === undefined) {
      return [];
    }
    const symbol = location.symbol === undefined
      ? undefined
      : file.symbols.find(s => s.id === location.symbol || s.name === location.symbol || s.id.endsWith(`#${location.symbol}`));
    const line = location.line;
    const hunk = line === undefined ? undefined : file.hunks.find(h => covers(h, line));
    const paths = symbol?.steps ?? hunk?.steps ?? file.steps;
    return paths.map(path => ({ path, label: review.steps.find(step => step.path === path)?.label ?? path }));
  }
}

/** Finds the steps a fix of one step's review concerns: that node for an output fix (or any fix on it), the step a pipeline fix changes. */
export class StepFixLocator implements FixStepLocator {
  constructor(private readonly node: FixStep, private readonly pipeline?: Pipeline) {}

  public steps(fix: FixDraft): FixStep[] {
    return fix.pipeline !== undefined ? pipelineFixSteps(this.pipeline, fix.pipeline) : [this.node];
  }
}

/** The PR a fix list belongs to: its id now and its repo ('' and '' for a step's list). */
export interface FixOwner {
  readonly pr: string;
  readonly repo: string;
}

/** A PR's fix list (immutable: every change answers a new list). */
export class FixList {
  public readonly fixes: readonly ReviewFix[];

  /** Every fix is stamped with the owner, so fixes saved under an older PR id (or none) read as this PR's. */
  constructor(
    public readonly owner: FixOwner,
    fixes: readonly ReviewFix[],
    private readonly nextNumber: number = nextAfter(fixes),
  ) {
    this.fixes = fixes.map(fix => fix.pr === owner.pr && fix.repo === owner.repo ? fix : { ...fix, pr: owner.pr, repo: owner.repo });
  }

  public get next(): number {
    return this.nextNumber;
  }

  public find(id: string): ReviewFix | undefined {
    return this.fixes.find(fix => fix.id === id);
  }

  /** The draft as `add` would store it; refused like `add` refuses it (incomplete, or a twin of a fix in the list). */
  public check(draft: FixDraft): FixDraft {
    const clean = cleanDraft(draft);
    const twin = this.fixes.findIndex(other => sameFix(other, clean));
    if (twin >= 0) {
      throw new FixRejected(`that is already fix #${twin + 1}`);
    }
    return clean;
  }

  /** Adds a fix; one with the same location and problem as a fix in the list is refused. */
  public add(draft: FixDraft, locator: FixStepLocator, at: string): { readonly list: FixList; readonly fix: ReviewFix } {
    const clean = this.check(draft);
    const steps = locator.steps(clean);
    const fix: ReviewFix = { id: `f${this.nextNumber}`, pr: this.owner.pr, repo: this.owner.repo, ...clean, steps, createdAt: at, updatedAt: at };
    return { list: new FixList(this.owner, [...this.fixes, fix], this.nextNumber + 1), fix };
  }

  public update(id: string, patch: FixPatch, locator: FixStepLocator, at: string): { readonly list: FixList; readonly fix: ReviewFix } {
    const current = this.find(id);
    if (current === undefined) {
      throw new FixRejected(`no fix ${id}`);
    }
    const merged: Record<string, unknown> = { ...current };
    if (patch.pipeline !== undefined) {
      if (current.pipeline === undefined) {
        throw new FixRejected(`fix ${id} is a code fix: it has no pipeline change`);
      }
      merged['pipeline'] = { ...current.pipeline, ...definedOnly(patch.pipeline) };
    }
    for (const key of ['file', 'symbol', 'line', 'output', 'problem', 'fix', 'priority'] as const) {
      const value = patch[key];
      if (value === null) {
        delete merged[key];
      } else if (value !== undefined) {
        merged[key] = value;
      }
    }
    const clean = cleanDraft(merged as unknown as FixDraft);
    const moved = clean.file !== current.file || clean.symbol !== current.symbol || clean.line !== current.line || clean.output !== current.output
      || clean.pipeline?.step !== current.pipeline?.step;
    const fix: ReviewFix = {
      id: current.id,
      pr: current.pr,
      repo: current.repo,
      ...clean,
      steps: moved ? locator.steps(clean) : current.steps,
      createdAt: current.createdAt,
      updatedAt: at,
    };
    return { list: new FixList(this.owner, this.fixes.map(f => f.id === id ? fix : f), this.nextNumber), fix };
  }

  public remove(id: string): FixList {
    if (this.find(id) === undefined) {
      throw new FixRejected(`no fix ${id}`);
    }
    return new FixList(this.owner, this.fixes.filter(fix => fix.id !== id), this.nextNumber);
  }

  /** A fix's number as the user sees it: its place in the list, from 1. */
  public numberOf(id: string): number {
    return this.fixes.findIndex(fix => fix.id === id) + 1;
  }
}

/** Renders a fix list as markdown: what a rerun gets as extra context. */
export class FixListMarkdown {
  /** `title`: the PR's title, `a · 2. API` for a slice's PR, else the repo. */
  public render(input: { readonly runId: string; readonly title: string; readonly fixes: readonly ReviewFix[]; readonly done: boolean }): string {
    const lines = [`# Fixes: ${input.title} (run ${input.runId})`, ''];
    lines.push(input.done ? 'The review is finished. Make these fixes in the code of this PR.' : 'The review is still going: this list may grow.', '');
    if (input.fixes.length === 0) {
      lines.push('No fixes were logged.', '');
      return lines.join('\n');
    }
    lines.push(...this.groups(input.fixes, '##'));
    return lines.join('\n');
  }

  /**
   * Every started subject's list of a run in one file: a `## Step <user form>` section per step with
   * fixes, in run order, then a section per PR with fixes (its title: the repo and the slice), in the
   * run's PR order; says which reviews aren't finished. `steps` holds only steps whose review started.
   */
  public renderRun(input: { readonly runId: string; readonly prs: readonly RunFixesSection[]; readonly steps?: readonly RunFixesSection[] }): string {
    const steps = input.steps ?? [];
    const prs = input.prs.filter(r => r.fixes.length > 0);
    const withSteps = steps.filter(r => r.fixes.length > 0);
    const total = [...prs, ...withSteps].reduce((sum, r) => sum + r.fixes.length, 0);
    const lines = [`# Fixes: run ${input.runId}`, ''];
    if (total === 0) {
      lines.push('No fixes were logged.', '');
      return lines.join('\n');
    }
    const reviewed = [
      ...withSteps.length > 0 ? [count(withSteps.length, 'step', 'steps')] : [],
      ...prs.length > 0 ? [count(prs.length, 'PR', 'PRs')] : [],
    ].join(' and ');
    const how = [
      ...withSteps.length > 0 ? ['A step\'s fixes are about what that step produced: its outputs, or how it is told to work.'] : [],
      ...prs.length > 0 ? ['Make each PR\'s fix in the code of its PR: its repo, and for a slice\'s PR that slice.'] : [],
    ].join(' ');
    lines.push(`${count(total, 'fix', 'fixes')} from the review of ${reviewed}. ${how}`, '');
    const unfinished = [...steps.filter(r => !r.done).map(r => `step ${r.title}`), ...input.prs.filter(r => !r.done).map(r => r.title)];
    if (unfinished.length > 0) {
      lines.push(`Not finished yet: the review of ${unfinished.join(', ')}.`, '');
    }
    for (const { title, fixes } of withSteps) {
      lines.push(`## Step ${title}`, '', ...this.groups(fixes, '###'));
    }
    for (const { title, fixes } of prs) {
      lines.push(`## PR ${title}`, '', ...this.groups(fixes, '###'));
    }
    return lines.join('\n');
  }

  /** Musts first, then nice to haves, numbered as in the list. */
  private groups(fixes: readonly ReviewFix[], heading: string): string[] {
    const lines: string[] = [];
    const numbered = fixes.map((fix, index) => ({ fix, number: index + 1 }));
    for (const [priority, title] of [['must', 'Must fix'], ['nice', 'Nice to have']] as const) {
      const group = numbered.filter(item => item.fix.priority === priority && item.fix.pipeline === undefined);
      if (group.length === 0) {
        continue;
      }
      lines.push(`${heading} ${title}`, '');
      for (const { fix, number } of group) {
        lines.push(`${heading}# ${number}. ${where(fix)}`, '');
        lines.push(`- Problem: ${oneLine(fix.problem)}`);
        lines.push(`- Fix: ${oneLine(fix.fix)}`);
        if (fix.steps.length > 0) {
          lines.push(`- Made by: ${fix.steps.map(step => `\`${step.label}\` (\`${step.path}\`)`).join(', ')}`);
        }
        lines.push('');
      }
    }
    const pipeline = numbered.filter(item => item.fix.pipeline !== undefined);
    if (pipeline.length > 0) {
      lines.push(`${heading} Pipeline fixes`, '', 'These change the pipeline, not the code: a Reforge runs with them already applied (the suggested pipeline). Nothing to do for them in the code.', '');
      for (const { fix, number } of pipeline) {
        lines.push(`${heading}# ${number}. \`${fix.pipeline?.target ?? ''}\` · step \`${fix.pipeline?.step ?? ''}\` (${fix.priority})`, '');
        lines.push(`- Problem: ${oneLine(fix.problem)}`);
        lines.push(`- Change: ${oneLine(fix.fix)}`, '');
      }
    }
    return lines;
  }
}

/** One subject's part of the run's markdown: its title (a PR's, or a step's user form), its fixes and whether its review is finished. */
export interface RunFixesSection {
  readonly title: string;
  readonly fixes: readonly ReviewFix[];
  readonly done: boolean;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `file:line` · `symbol`, `output` `name:line`, or as much of it as is known. */
export function where(fix: { readonly file?: string; readonly symbol?: string; readonly line?: number; readonly output?: string; readonly pipeline?: PipelineChange }): string {
  if (fix.pipeline !== undefined) {
    return `pipeline \`${fix.pipeline.target}\` · step \`${fix.pipeline.step}\``;
  }
  if (fix.output !== undefined) {
    return `output \`${fix.output}${fix.line !== undefined ? `:${fix.line}` : ''}\``;
  }
  const parts: string[] = [];
  if (fix.file !== undefined) {
    parts.push(`\`${fix.file}${fix.line !== undefined ? `:${fix.line}` : ''}\``);
  }
  if (fix.symbol !== undefined) {
    parts.push(`\`${fix.symbol}\``);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Whole PR';
}

/** Same file, line, symbol and problem (case and spacing aside): the same fix. */
function sameFix(a: FixDraft, b: FixDraft): boolean {
  const norm = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();
  return a.file === b.file && a.line === b.line && a.symbol === b.symbol && a.output === b.output && norm(a.problem) === norm(b.problem)
    && a.pipeline?.target === b.pipeline?.target && a.pipeline?.step === b.pipeline?.step;
}

function cleanDraft(draft: FixDraft): FixDraft {
  const problem = typeof draft.problem === 'string' ? draft.problem.trim() : '';
  const fix = typeof draft.fix === 'string' ? draft.fix.trim() : '';
  if (problem === '') {
    throw new FixRejected('a fix needs a problem: what is wrong');
  }
  if (fix === '') {
    throw new FixRejected('a fix needs a fix: what to change');
  }
  if (draft.priority !== 'must' && draft.priority !== 'nice') {
    throw new FixRejected('a fix\'s priority is `must` or `nice`');
  }
  if (draft.kind === 'pipeline' || draft.pipeline !== undefined) {
    return { problem, fix, priority: draft.priority, kind: 'pipeline', pipeline: cleanChange(draft.pipeline) };
  }
  if (draft.kind !== undefined && draft.kind !== 'code') {
    throw new FixRejected('a fix\'s kind is `code` or `pipeline`');
  }
  const file = optionalText(draft.file);
  const symbol = optionalText(draft.symbol);
  const output = optionalText(draft.output);
  const line = draft.line;
  if (line !== undefined && (!Number.isInteger(line) || line < 1)) {
    throw new FixRejected('a fix\'s line is a whole number from 1');
  }
  return {
    ...file !== undefined ? { file } : {},
    ...symbol !== undefined ? { symbol } : {},
    ...line !== undefined ? { line } : {},
    ...output !== undefined ? { output } : {},
    problem,
    fix,
    priority: draft.priority,
  };
}

/** A pipeline fix's change, trimmed: a target inside the pipeline folder, a step and a diff. */
function cleanChange(change: Partial<PipelineChange> | undefined): PipelineChange {
  const target = optionalText(change?.target)?.replace(/^\.\//, '');
  const step = optionalText(change?.step);
  const diff = typeof change?.diff === 'string' && change.diff.trim() !== '' ? change.diff : undefined;
  if (target === undefined || step === undefined || diff === undefined) {
    throw new FixRejected('a pipeline fix needs its target file, the step it concerns and the diff');
  }
  if (target.startsWith('/') || target.split('/').includes('..')) {
    throw new FixRejected('a pipeline fix\'s target is a path inside the pipeline folder: `pipeline.yaml` or a file it references');
  }
  return { target, step, diff: diff.endsWith('\n') ? diff : `${diff}\n` };
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function covers(hunk: ReviewHunk, line: number): boolean {
  return line >= hunk.newStart && line < hunk.newStart + Math.max(hunk.newLines, 1);
}

function nextAfter(fixes: readonly ReviewFix[]): number {
  return fixes.reduce((highest, fix) => Math.max(highest, Number(fix.id.slice(1)) || 0), 0) + 1;
}

function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ');
}
