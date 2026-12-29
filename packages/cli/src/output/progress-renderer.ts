/**
 * @mechanic progress-renderer
 * @responsibility Render a live run's events as terminal progress.
 * @hides An Observer on a RunHandle. Hides the pause lines (requested, a target as "will pause after <step[:slice]>" (r28), withdrawn, paused before a node with how to resume or rerun from there, resumed), TTY colours, indentation by step-path, quiet/default/verbose levels (verbose streams command output and agent messages), reused nodes dimmed and changed-step warnings with their components, a step's own warning as `⚠ <step[:slice]>: <message>` under its node at every level including quiet, and the final line (with the count of step warnings); patched nodes marked, replayed commits per repo, and a replay conflict handed to the agent (repo, files).
 * @interface attach(RunHandle, level, priorStepWarnings?) → detach.
 * @dependsOn engine-api, engine-event, step-path-codec
 * @rejected Printing from inside the engine: rejected by the engine ↔ client contract.
 */
import { stepPathCodec } from '@limnos/engine';
import type { EngineEvent, RunHandle } from '@limnos/engine';

export type ProgressLevel = 'quiet' | 'default' | 'verbose';

const COLORS = { green: 32, red: 31, yellow: 33, dim: 2, bold: 1, cyan: 36 } as const;
type Color = keyof typeof COLORS;

export class ProgressRenderer {
  constructor(
    private readonly out: (text: string) => void,
    private readonly color: boolean,
  ) {}

  /**
   * `priorStepWarnings` is what a resumed run's record already holds (`run.stepWarnings`, from
   * before the pause): a resumed handle replays only the events after the resume, so the final
   * line counts those plus every new step `Warning`, each once.
   */
  public attach(handle: Pick<RunHandle, 'subscribe'>, level: ProgressLevel, priorStepWarnings = 0): () => void {
    const tally = { stepWarnings: priorStepWarnings };
    return handle.subscribe(event => {
      if (event.type === 'Warning' && event.source === 'step') {
        tally.stepWarnings++;
      }
      for (const line of this.lines(event, level, tally.stepWarnings)) {
        this.out(line);
      }
    });
  }

  /** The lines an event prints at a level; most events print one line or none. */
  private lines(event: EngineEvent, level: ProgressLevel, stepWarnings: number): string[] {
    const quiet = level === 'quiet';
    switch (event.type) {
      case 'RunStarted':
        return quiet ? [] : [
          `${this.paint('bold', `run ${event.runId}`)}  ${event.pipeline}  ${this.paint('dim', `repos ${event.repos.join(', ')}`)}`,
          ...event.parent !== undefined ? [`  ${this.paint('dim', `rerun of ${event.parent} from ${event.from ?? '?'}  mode ${event.mode ?? 'reforge'}`)}`] : [],
          ...event.extraContext > 0 ? [`  ${this.paint('dim', `extra context: ${event.extraContext} entr${event.extraContext === 1 ? 'y' : 'ies'}`)}`] : [],
        ];
      case 'RunFinished':
        return [`${this.paint('green', '✓')} run ${event.runId} succeeded in ${seconds(event.durationMs)}${this.warned(stepWarnings)}`];
      case 'RunFailed':
        return [`${this.paint('red', '✗')} run ${event.runId} failed${event.path !== undefined ? ` at ${event.path}` : ''} after ${seconds(event.durationMs)}: ${event.error}${this.warned(stepWarnings)}`];
      case 'PauseRequested':
        return event.after !== undefined
          ? [`${this.paint('yellow', '‖')} will pause after ${event.after}`]
          : [`${this.paint('yellow', '‖')} pause requested: the current step finishes, then run ${event.runId} pauses`];
      case 'PauseCancelled':
        return [`${this.paint('dim', '‖ pause request withdrawn: the run goes on')}`];
      case 'RunPaused': {
        const point = pausePoint(event.before);
        return [
          `${this.paint('yellow', '‖')} run ${event.runId} paused before ${point.label} after ${seconds(event.durationMs)}`,
          `  ${this.paint('dim', `resume: limnos resume ${event.runId}   or rerun with changes: limnos rerun ${event.runId} --from ${point.from}`)}`,
        ];
      }
      case 'RunResumed':
        return [`${this.paint('bold', `run ${event.runId}`)}  resumed from ${pausePoint(event.before).label}`];
      case 'BranchCreated':
        return quiet ? [] : [`${this.indent(event.path)}${this.paint('dim', `branch ${event.repo}  ${event.branch} @ ${short(event.sha)}`)}`];
      case 'StepStarted':
        return quiet ? [] : [`${this.indent(event.path)}${this.paint('cyan', '▸')} ${event.path}  ${this.paint('dim', event.patch === true ? `${event.kind}, patch` : event.kind)}`];
      case 'StepFinished':
        return quiet ? [] : [`${this.indent(event.path)}${this.paint('green', '✓')} ${event.path}  ${this.paint('dim', [seconds(event.durationMs), ...agentFacts(event)].join('  '))}`];
      case 'StepFailed':
        return [`${this.indent(event.path)}${this.paint('red', '✗')} ${event.path}  ${this.paint('dim', seconds(event.durationMs))}  ${event.error}`];
      case 'StepReused':
        return quiet ? [] : [`${this.indent(event.path)}${this.paint('dim', `= ${event.path} reused from ${event.from}`)}`];
      case 'SliceStarted':
        return quiet ? [] : [`${this.indent(event.path)}${this.paint('cyan', '▸')} ${event.path}  ${event.title}`];
      case 'SliceFinished':
        return quiet ? [] : [`${this.indent(event.path)}${this.paint('green', '✓')} ${event.path}  ${this.paint('dim', seconds(event.durationMs))}`];
      case 'SliceFailed':
        return [`${this.indent(event.path)}${this.paint('red', '✗')} ${event.path}  ${event.error}`];
      case 'Committed':
        return quiet ? [] : [`${this.indent(event.path)}  ${this.paint('dim', `↳ ${event.repo}  ${short(event.sha)}  ${event.message.split('\n')[0] ?? ''}`)}`];
      case 'Replayed':
        if (event.conflicted !== undefined) {
          return [`${this.indent(event.path)}  ${this.paint('yellow', `⇄ ${event.repo}  replaying ${event.commits.length} commit(s) conflicted in ${event.conflicted.join(', ')}; handed to the agent`)}`];
        }
        return quiet ? [] : [`${this.indent(event.path)}  ${this.paint('dim', `⇄ ${event.repo}  replayed ${event.commits.length} commit(s)${event.tip !== undefined ? ` → ${short(event.tip)}` : ''}`)}`];
      case 'Warning':
        if (event.source === 'step') {
          // A step's own warning prints at every level, quiet included.
          return [`${this.indent(event.path)}${this.paint('yellow', '⚠')} ${userForm(event.path)}: ${event.message}`];
        }
        return [
          `${this.indent(event.path)}${this.paint('yellow', '!')} ${event.message}`,
          ...event.changed !== undefined ? [`${this.indent(event.path)}  ${this.paint('dim', `changed: ${event.changed.join(', ')}; its outputs are reused as they are`)}`] : [],
        ];
      case 'Log':
        return level === 'verbose' ? this.stream(event.path, event.text) : [];
      case 'Message':
        return level === 'verbose' ? this.message(event.path, event.role, event.text) : [];
    }
  }

  /** The final line's count of step warnings, when there were any. */
  private warned(count: number): string {
    return count > 0 ? `  ${this.paint('yellow', `⚠ ${count} step warning${count === 1 ? '' : 's'}`)}` : '';
  }

  private stream(path: string, text: string): string[] {
    return text.split('\n').filter(line => line.trim() !== '').map(line => `${this.indent(path)}  ${this.paint('dim', '│')} ${line}`);
  }

  /** Agent text streams like output; a tool call is one dimmed `→` line, so the two read apart. */
  private message(path: string, role: 'assistant' | 'tool', text: string): string[] {
    if (role === 'assistant') {
      return this.stream(path, text);
    }
    return [`${this.indent(path)}  ${this.paint('dim', `│ → ${text.replace(/\s+/g, ' ').trim()}`)}`];
  }

  /** Two spaces per level of the step-path: a sub-step of a slice sits deeper than a top-level step. */
  private indent(path: string | undefined): string {
    if (path === undefined) {
      return '  ';
    }
    const parsed = stepPathCodec.parseStorage(path);
    const depth = parsed.ok ? 1 + (parsed.value.slice !== undefined ? 1 : 0) + (parsed.value.subStep !== undefined ? 1 : 0) : 1;
    return '  '.repeat(depth);
  }

  private paint(color: Color, text: string): string {
    return this.color ? `\u001b[${COLORS[color]}m${text}\u001b[0m` : text;
  }
}

/**
 * A node a run paused before, for people: its user form (`build:02/check`) and the rerun point
 * that starts there (a sub-step's slice, `build:02`, since a rerun starts at a step or slice).
 */
export function pausePoint(storagePath: string): { readonly label: string; readonly from: string } {
  const parsed = stepPathCodec.parseStorage(storagePath);
  if (!parsed.ok) {
    return { label: storagePath, from: storagePath };
  }
  const { step, slice } = parsed.value;
  return { label: stepPathCodec.format(parsed.value, 'user'), from: stepPathCodec.format(slice !== undefined ? { step, slice } : { step }, 'user') };
}

/** A storage path in user form (`build:02-auth/verify`), as it is when it doesn't parse. */
export function userForm(storagePath: string | undefined): string {
  if (storagePath === undefined) {
    return '?';
  }
  const parsed = stepPathCodec.parseStorage(storagePath);
  return parsed.ok ? stepPathCodec.format(parsed.value, 'user') : storagePath;
}

export function seconds(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : ms < 3_600_000 ? `${Math.floor(ms / 60_000)}m${String(Math.round(ms / 1000) % 60).padStart(2, '0')}s` : `${(ms / 3_600_000).toFixed(1)}h`;
}

/** Dollars: cents from a dollar up, otherwise four decimals so a cheap agent step doesn't read as $0.00. */
export function cost(usd: number): string {
  return usd >= 1 || usd === 0 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

/** Cost and turns of an agent step, when it reported them. */
export function agentFacts(facts: { readonly costUsd?: number; readonly turns?: number }): string[] {
  return [
    ...facts.costUsd !== undefined ? [cost(facts.costUsd)] : [],
    ...facts.turns !== undefined ? [`${facts.turns} turn${facts.turns === 1 ? '' : 's'}`] : [],
  ];
}

export function short(sha: string): string {
  return sha.slice(0, 7);
}
