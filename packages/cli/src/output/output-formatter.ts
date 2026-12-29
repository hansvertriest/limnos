/**
 * @mechanic output-formatter
 * @responsibility Render the engine's returned data for the terminal or as JSON.
 * @hides Strategy: a text formatter and a JSON formatter (`--json`). Hides tables, a paused run (paused before which node, how to resume or rerun from there) and a pending pause request (plain: 'pausing'; a target: 'will pause after <step[:slice]>', r28), the step/slice tree, durations and cost formatting, validation errors with their YAML paths, a run's mode and extra context (in `show`, and marked in `list`), step warnings (a mark and count on nodes and on runs in `list`, a Step warnings section in `show`, apart from the engine's warnings; `--json` passes the stored fields through), a patched marker on nodes with the commits they replayed and the conflicts they resolved, and a rerun preview (`rerun --dry-run`: per node reuse / run / patch / fresh / skip, the restore tips, the commits a patch replays, warnings, the pause target and the row it pauses after).
 * @interface format(validation-errors | run summaries | run + step-runs | refs | output | rerun-preview-result) → string.
 * @dependsOn engine-api, pipeline, validation-error, run, step-run, refs, step-path-codec, progress-renderer, rerun-preview-result
 * @rejected Formatting inside each command: list and show would format runs differently and --json would be re-implemented five times.
 */
import { relative } from 'node:path';
import { stepPathCodec } from '@limnos/engine';
import type { LoadResult, Pipeline, PreviewAction, Refs, RerunPreview, RunDetails, RunSummary, StepRun, TranscriptEntry, ValidationError } from '@limnos/engine';
import { agentFacts, cost, pausePoint, seconds, short, userForm } from './progress-renderer.js';

/** One output of a step, with its contents. */
export interface OutputView {
  readonly name: string;
  readonly path: string;
  readonly content: string | undefined;
}

/** Renders engine data as a string; one strategy per output mode. */
export interface OutputFormatter {
  /** The result of validating the pipeline at `path` (as the user typed it). */
  validation(path: string, result: LoadResult): string;
  /** Errors in a run request (bad inputs, repos or `--to`) for the pipeline at `path`. */
  requestErrors(path: string, errors: readonly ValidationError[]): string;
  runList(runs: readonly RunSummary[]): string;
  /** A run, its node tree and its branches; `repo` narrows branches and commits to one repo. */
  run(details: RunDetails, refs: Refs | undefined, repo?: string): string;
  /** One node with its outputs. */
  step(step: StepRun, outputs: readonly OutputView[]): string;
  /** Several nodes, e.g. one slice's sub-steps (`--step build:02`). */
  nodes(steps: readonly StepRun[]): string;
  transcript(step: StepRun, entries: readonly TranscriptEntry[]): string;
  /** What a rerun would do (`rerun --dry-run`): per node its action and warning, the restore tips, the extra context. */
  rerunPreview(preview: RerunPreview): string;
}

/** Human-readable output for a terminal. */
export class TextFormatter implements OutputFormatter {
  constructor(private readonly cwd: string) {}

  public validation(path: string, result: LoadResult): string {
    if (result.ok) {
      return `OK  ${path}  ${this.describe(result.pipeline)}`;
    }
    const count = result.errors.length;
    return this.errorLines(`FAILED  ${path}  ${count} error${count === 1 ? '' : 's'}`, result.errors);
  }

  public requestErrors(path: string, errors: readonly ValidationError[]): string {
    return this.errorLines(`FAILED  ${path}  the run was not started`, errors);
  }

  public runList(runs: readonly RunSummary[]): string {
    if (runs.length === 0) {
      return 'no runs yet';
    }
    return table(['ID', 'PIPELINE', 'STATUS', 'PARENT', 'MODE', 'DURATION', 'COST'], runs.map(run => [
      run.id, run.pipeline, `${runStatus(run)}${warnMark(run.stepWarnings)}`, run.parent ?? '-', `${run.mode ?? '-'}${run.hasExtraContext ? ' +context' : ''}`, run.durationMs !== undefined ? seconds(run.durationMs) : '-', cost(run.costUsd),
    ]));
  }

  public run({ run, steps, pauseRequest }: RunDetails, refs: Refs | undefined, repo?: string): string {
    const lines = [
      `run ${run.id}  ${run.pipeline}  ${runStatus({ ...run, ...pauseRequest === undefined ? {} : pauseRequest.after === undefined ? { pauseRequested: true } : { pauseAfter: pauseRequest.after } })}`,
      `  started ${run.startedAt}${run.durationMs !== undefined ? `  ${run.status === 'paused' ? 'ran' : 'took'} ${seconds(run.durationMs)}` : ''}  cost ${cost(run.costUsd)}`,
    ];
    if (run.status === 'paused' && run.pausedBefore !== undefined) {
      const point = pausePoint(run.pausedBefore);
      lines.push(`  paused ${run.pausedAt ?? ''}: resume with \`limnos resume ${run.id}\`, or edit the pipeline and \`limnos rerun ${run.id} --from ${point.from}\``);
    }
    if (pauseRequest?.after !== undefined) {
      lines.push(`  will pause after ${pauseRequest.after} (\`limnos pause ${run.id} --cancel\` withdraws it, \`limnos pause ${run.id}\` pauses after the current step instead)`);
    } else if (pauseRequest !== undefined) {
      lines.push(`  pause requested ${pauseRequest.requestedAt}: pauses after the current step (\`limnos pause ${run.id} --cancel\` withdraws it)`);
    }
    if (run.parent !== undefined) {
      lines.push(`  rerun of ${run.parent} from ${run.from ?? '?'}  mode ${run.mode ?? 'reforge'}`);
    }
    if (run.to !== undefined) {
      lines.push(`  stopped after ${run.to}`);
    }
    if (run.error !== undefined) {
      lines.push(`  error: ${run.error}`);
    }
    for (const warning of run.warnings) {
      lines.push(`  warning: ${warning}`);
    }
    const inputs = Object.entries(run.inputs);
    if (inputs.length > 0) {
      lines.push('', 'inputs');
      for (const [name, value] of inputs) {
        lines.push(`  ${name}  ${value.type === 'file' ? this.path(value.path) : JSON.stringify(value.value)}`);
      }
    }
    if (run.extraContext.length > 0) {
      lines.push('', 'extra context');
      for (const entry of run.extraContext) {
        const by = entry.addedBy === run.id ? 'this run' : entry.addedBy;
        lines.push(entry.kind === 'text' ? `  text  ${JSON.stringify(entry.note)}  (${by})` : `  file  ${this.path(entry.path)}  (${by}, from ${this.path(entry.source)})`);
      }
    }
    const stepWarnings = run.stepWarnings ?? [];
    if (stepWarnings.length > 0) {
      // The steps' own warnings, apart from the engine's warnings above (r21).
      lines.push('', 'step warnings');
      for (const warning of stepWarnings) {
        lines.push(`  ⚠ ${userForm(warning.path)}: ${warning.message}`);
      }
    }
    lines.push('', 'steps', ...this.tree(steps, repo));
    lines.push('', 'branches');
    for (const binding of Object.values(run.repos).filter(b => repo === undefined || b.name === repo)) {
      const repoRefs = refs?.[binding.name];
      lines.push(`  ${binding.name}  ${binding.path}  (base ${binding.base} @ ${short(binding.baseSha)})`);
      lines.push(`    ${binding.branch} @ ${repoRefs !== undefined ? short(repoRefs.sha) : '-'}  worktree ${this.path(binding.worktree)}`);
      // Slice keys are zero-padded, so sorting them gives stack order.
      for (const [key, ref] of Object.entries(repoRefs?.slices ?? {}).sort(([x], [y]) => x.localeCompare(y))) {
        lines.push(`    ${key}  ${ref.branch} @ ${short(ref.sha)}`);
      }
    }
    if (repo !== undefined && run.repos[repo] === undefined) {
      lines.push(`  the run has no repo \`${repo}\``);
    }
    return lines.join('\n');
  }

  public step(step: StepRun, outputs: readonly OutputView[]): string {
    const lines = [...this.stepLines(step), ...this.tokenLines(step)];
    for (const warning of step.warnings ?? []) {
      lines.push(`  ⚠ ${warning}`);
    }
    for (const output of outputs) {
      lines.push('', `--- ${output.name}  ${this.path(output.path)}`, output.content === undefined ? '(missing)' : output.content.trimEnd());
    }
    if (outputs.length === 0) {
      lines.push('', 'no outputs');
    }
    return lines.join('\n');
  }

  public nodes(steps: readonly StepRun[]): string {
    return this.tree(steps).join('\n');
  }

  public transcript(step: StepRun, entries: readonly TranscriptEntry[]): string {
    const lines = [...this.stepLines(step), ...this.tokenLines(step)];
    for (const entry of entries) {
      lines.push('', entry.type === 'log' ? `--- ${entry.stream}` : `--- ${entry.role}`, entry.text.trimEnd());
    }
    if (entries.length === 0) {
      lines.push('', 'no transcript');
    }
    return lines.join('\n');
  }

  public rerunPreview(preview: RerunPreview): string {
    const lines = [
      `rerun preview of ${preview.parent} from ${preview.from}  mode ${preview.mode}  (nothing was started)`,
      `  pipeline ${preview.pipeline.name}  ${this.path(preview.pipeline.file)}  (${preview.pipeline.snapshot ? 'the parent\'s snapshot' : 'current files'})`,
    ];
    if (preview.to !== undefined) {
      lines.push(`  stops after ${preview.to}`);
    }
    if (preview.pauseAfter !== undefined) {
      lines.push(`  will pause after ${preview.pauseAfter}`);
    }
    for (const warning of preview.warnings) {
      lines.push(`  warning: ${warning}`);
    }
    lines.push('', 'steps');
    for (const node of preview.nodes) {
      const indent = '  '.repeat(node.path.split('/').length);
      const from = node.reusedFrom !== undefined ? ` from ${node.reusedFrom}` : '';
      lines.push(`${indent}${ACTION_MARK[node.action]} ${node.path}  ${node.kind}  ${node.action}${from}${node.pausesAfter === true ? '  ‖ pauses after' : ''}`);
      if (node.slicesRegenerated === true) {
        lines.push(`${indent}    slices: made again by an earlier step, unknown until it has run`);
      }
      if (node.warning !== undefined) {
        lines.push(`${indent}    ! ${node.warning.changed !== undefined ? `changed: ${node.warning.changed.join(', ')}; its outputs are reused as they are` : node.warning.message}`);
      }
    }
    lines.push('', 'restore');
    for (const [repo, point] of Object.entries(preview.restore)) {
      lines.push(`  ${repo}  run branch @ ${short(point.sha)}`);
      for (const slice of point.slices) {
        lines.push(`    ${slice.key} @ ${short(slice.sha)}`);
      }
    }
    if (preview.replay !== undefined) {
      lines.push('', 'replay');
      for (const [repo, nodes] of Object.entries(preview.replay)) {
        for (const node of nodes) {
          lines.push(`  ${repo}  ${node.path}  ${node.commits.length} commit${node.commits.length === 1 ? '' : 's'}: ${node.commits.map(short).join(' ')}`);
        }
      }
      if (Object.keys(preview.replay).length === 0) {
        lines.push('  no commits to replay');
      }
    }
    if (preview.extraContext.length > 0) {
      lines.push('', 'extra context');
      for (const entry of preview.extraContext) {
        const by = entry.addedBy ?? 'this rerun';
        lines.push(entry.kind === 'text' ? `  text  ${JSON.stringify(entry.note)}  (${by})` : `  file  ${this.path(entry.source)}  (${by})`);
      }
    }
    return lines.join('\n');
  }

  /** Nodes in run order, with a header line where a stack's slice begins. */
  private tree(steps: readonly StepRun[], repo?: string): string[] {
    const lines: string[] = [];
    let current: string | undefined;
    for (const step of steps) {
      const parsed = stepPathCodec.parseStorage(step.path);
      const slice = parsed.ok && parsed.value.slice !== undefined ? stepPathCodec.format({ step: parsed.value.step, slice: parsed.value.slice }, 'storage') : undefined;
      if (slice !== undefined && slice !== current) {
        const nodes = steps.filter(s => s.path.startsWith(`${slice}/`));
        const status = sliceStatus(nodes);
        lines.push(`    ${MARK[status]} ${slice}  slice  ${status}${warnMark(nodes.reduce((n, s) => n + (s.warnings?.length ?? 0), 0))}`);
      }
      current = slice;
      lines.push(...this.stepLines(step, repo));
    }
    return lines;
  }

  private stepLines(step: StepRun, repo?: string): string[] {
    const indent = '  '.repeat(step.path.split('/').length);
    const facts = [
      step.durationMs !== undefined ? seconds(step.durationMs) : undefined,
      step.exitCode !== undefined ? `exit ${step.exitCode}` : undefined,
      ...agentFacts(step),
    ].filter(fact => fact !== undefined);
    const status = step.status === 'reused' && step.reusedFrom !== undefined ? `reused from ${step.reusedFrom}` : step.status;
    const patched = step.patchedFrom !== undefined ? `  patched from ${step.patchedFrom}` : '';
    const lines = [`${indent}${MARK[step.status]} ${step.path}  ${step.kind}  ${status}${patched}${warnMark(step.warnings?.length ?? 0)}${facts.length > 0 ? `  ${facts.join('  ')}` : ''}`];
    if (step.error !== undefined) {
      lines.push(`${indent}    error: ${step.error}`);
    }
    for (const [name, commits] of Object.entries(step.replayed ?? {}).filter(([name]) => repo === undefined || name === repo)) {
      if (commits.length > 0) {
        lines.push(`${indent}    replayed ${name}  ${commits.map(short).join(' ')}`);
      }
    }
    for (const conflict of (step.resolvedConflicts ?? []).filter(c => repo === undefined || c.repo === repo)) {
      lines.push(`${indent}    resolved conflict ${conflict.repo}  ${conflict.files.join(', ')}`);
    }
    for (const [name, path] of Object.entries(step.outputs)) {
      lines.push(`${indent}    output ${name}  ${this.path(path)}`);
    }
    for (const [name, sha] of Object.entries(step.commits).filter(([name]) => repo === undefined || name === repo)) {
      lines.push(`${indent}    commit ${name}  ${short(sha)}`);
    }
    return lines;
  }

  /** An agent step's token usage, for the single-step views. */
  private tokenLines(step: StepRun): string[] {
    const tokens = step.tokens;
    if (tokens === undefined) {
      return [];
    }
    const parts = [`in ${count(tokens.input)}`, `out ${count(tokens.output)}`];
    if (tokens.cacheRead !== undefined || tokens.cacheWrite !== undefined) {
      parts.push(`cache read ${count(tokens.cacheRead ?? 0)}`, `cache write ${count(tokens.cacheWrite ?? 0)}`);
    }
    return [`${'  '.repeat(step.path.split('/').length)}    tokens  ${parts.join('  ')}`];
  }

  private errorLines(title: string, errors: readonly ValidationError[]): string {
    const lines = [title];
    for (const error of errors) {
      lines.push(`  ${this.where(error)}  ${error.code}`, `      ${error.message}`);
    }
    return lines.join('\n');
  }

  private path(path: string): string {
    const rel = relative(this.cwd, path);
    return rel.startsWith('..') ? path : rel;
  }

  private describe(pipeline: Pipeline): string {
    const steps = pipeline.steps.reduce((n, step) => n + (step.kind === 'stack' ? 1 + step.steps.length : 1), 0);
    const repos = Object.values(pipeline.inputs).filter(input => input.type === 'git').map(input => input.name);
    return `(${pipeline.name}: ${steps} steps, repos ${repos.join(', ')})`;
  }

  private where(error: ValidationError): string {
    const file = error.file !== undefined ? relative(this.cwd, error.file) : '';
    const position = error.line !== undefined ? `:${error.line}:${error.column ?? 1}` : '';
    const location = file !== '' ? `${file}${position}` : '';
    return [location, error.path].filter(part => part !== '').join('  ') || '(pipeline)';
  }
}

/** The engine's data as JSON, unchanged (`--json`). */
export class JsonFormatter implements OutputFormatter {
  public validation(_path: string, result: LoadResult): string {
    return json(result);
  }

  public requestErrors(_path: string, errors: readonly ValidationError[]): string {
    return json({ ok: false, errors });
  }

  public runList(runs: readonly RunSummary[]): string {
    return json(runs);
  }

  public run(details: RunDetails, refs: Refs | undefined, repo?: string): string {
    if (repo === undefined) {
      return json({ ...details, refs: refs ?? {} });
    }
    const repoRefs = refs?.[repo];
    return json({ ...details, refs: repoRefs !== undefined ? { [repo]: repoRefs } : {} });
  }

  public step(step: StepRun, outputs: readonly OutputView[]): string {
    return json({ step, outputs });
  }

  public nodes(steps: readonly StepRun[]): string {
    return json(steps);
  }

  public transcript(step: StepRun, entries: readonly TranscriptEntry[]): string {
    return json({ step, transcript: entries });
  }

  public rerunPreview(preview: RerunPreview): string {
    return json(preview);
  }
}

const ACTION_MARK: Readonly<Record<PreviewAction, string>> = {
  reuse: '=', run: '▸', patch: '~', fresh: '+', skip: '-',
};

/** A run's status for people: `paused before write-b`, `running, pausing`, `running, will pause after build:02`, or the status. */
function runStatus(run: { readonly status: RunSummary['status']; readonly pausedBefore?: string; readonly pauseRequested?: true; readonly pauseAfter?: string }): string {
  if (run.status === 'paused') {
    return run.pausedBefore !== undefined ? `paused before ${pausePoint(run.pausedBefore).label}` : 'paused';
  }
  if (run.status === 'running' && run.pauseRequested === true) {
    return 'running, pausing';
  }
  return run.status === 'running' && run.pauseAfter !== undefined ? `running, will pause after ${run.pauseAfter}` : run.status;
}

const MARK: Readonly<Record<StepRun['status'], string>> = {
  pending: '·', running: '▸', succeeded: '✓', failed: '✗', reused: '=', skipped: '-',
};

/** A slice's status from its sub-nodes. */
function sliceStatus(nodes: readonly StepRun[]): StepRun['status'] {
  const has = (status: StepRun['status']) => nodes.some(node => node.status === status);
  const all = (...statuses: StepRun['status'][]) => nodes.length > 0 && nodes.every(node => statuses.includes(node.status));
  if (has('failed') || has('running')) {
    return has('failed') ? 'failed' : 'running';
  }
  if (all('skipped')) {
    return 'skipped';
  }
  if (all('reused')) {
    return 'reused';
  }
  return all('succeeded', 'reused') ? 'succeeded' : 'pending';
}

/** A step-warning mark with its count, or nothing. */
function warnMark(count: number): string {
  return count > 0 ? ` ⚠${count}` : '';
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function count(n: number): string {
  return n.toLocaleString('en-US');
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = header.map((title, i) => Math.max(title.length, ...rows.map(row => (row[i] ?? '').length)));
  const line = (cells: readonly string[]) => cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join('  ').trimEnd();
  return [line(header), ...rows.map(line)].join('\n');
}
