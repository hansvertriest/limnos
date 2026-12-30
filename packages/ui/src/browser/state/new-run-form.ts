/**
 * @mechanic new-run-form
 * @responsibility Own the New run form: build a run request from a pipeline's declared inputs and start it.
 * @hides A form controller. Hides which inputs are required (no value and no default), splitting values into inputs (file, text), repo paths (git) and bases (git), leaving out empty values so the engine applies its defaults, each git input's base (it starts as the pipeline's `base`; only a non-empty value that differs from it is sent as an override), the branch choices per git input (asked of the server for the input's effective path, the typed path else the input's default, again whenever that path changes, after a short pause in typing; Limnos's own run branches (`limnos/…`) after the others; an answer for a path that is no longer current is dropped; a path that is not a repo or a failed listing leaves no choices and no error, since starting the run reports the path), the Pause after choices (the pipeline's top-level steps in run order up to `to`, a stack as a whole since its slices don't exist yet, "don't pause" first and the default), and putting the server's validation errors on their fields (`pauseAfter` and `bases.<name>` on the base field included).
 * @interface new NewRunForm(gateway); select(entry); setValue(name, value); setBase(name, ref); baseOf(name) → the current base; branchChoices(name) → { local, remote } | none; setTo(step); setPauseAfter(step | none); pauseChoices(); missing(); start() → new run id or undefined.
 * @dependsOn ui-api-client, ui-api-contract, validation-error
 * @rejected Validating paths or repos in the browser: the engine's input binder already does, and its errors come back on the same fields.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { ApiFailure, NO_ERRORS } from '../api/ui-api-client';
import type { FieldErrors } from '../api/ui-api-client';
import type { InputSpec, PipelineEntry, PipelineStepEntry, RepoBranches, StartRunBody, StartedRun } from '../../contract/ui-api-contract';

/** The server calls the form makes (a slice of ui-api-client). */
export interface StartRunGateway {
  startRun(body: StartRunBody): Promise<StartedRun>;
  listBranches(path: string): Promise<RepoBranches>;
}

/** The timer the branch listing waits on after typing (injectable for tests). */
export interface FormTimer {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const browserTimer: FormTimer = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** How long the form waits after the last keystroke in a repo path before listing its branches. */
export const BRANCH_LIST_DELAY_MS = 300;

/** The branches a git input can be based on, as the base field suggests them. */
export interface BranchChoices {
  readonly local: readonly string[];
  readonly remote: readonly string[];
}

/** The field a git input's base and its errors live on. */
export function baseFieldOf(name: string): string {
  return `bases.${name}`;
}

/** The pipeline's default base of each git input. */
function defaultBases(entry: PipelineEntry): Record<string, string> {
  return Object.fromEntries(entry.inputs.flatMap(input => input.type === 'git' ? [[input.name, input.base]] : []));
}

/** The path a git input's branches are listed for: the typed path, else the input's default. */
/** Limnos's own run and slice branches (`limnos/<run-id>/…`), offered after the others. */
const RUN_BRANCH = /^(?:[^/]+\/)?limnos\//;

/** A branch list with Limnos's run branches moved after the others, each part in its order. */
export function runBranchesLast(branches: readonly string[]): string[] {
  return [...branches.filter(branch => !RUN_BRANCH.test(branch)), ...branches.filter(branch => RUN_BRANCH.test(branch))];
}

function effectivePath(input: InputSpec, values: Readonly<Record<string, string>>): string {
  const typed = (values[input.name] ?? '').trim();
  return typed !== '' ? typed : (input.default ?? '').trim();
}

/** The field an input's value and its errors live on: `repos.<name>` for a git input, else `inputs.<name>`. */
export function fieldOf(input: InputSpec): string {
  return input.type === 'git' ? `repos.${input.name}` : `inputs.${input.name}`;
}

/** Whether the run can't start without a value for this input. */
export function isRequired(input: InputSpec): boolean {
  return input.default === undefined && (input.type === 'git' || input.required);
}

/** The required inputs that have no value yet. */
export function missingInputs(entry: PipelineEntry, values: Readonly<Record<string, string>>): InputSpec[] {
  return entry.inputs.filter(input => isRequired(input) && (values[input.name] ?? '').trim() === '');
}

/**
 * The steps a new run can pause after: the top-level steps before the one it stops at (`to`, or
 * the last step), in run order. A stack is one choice: its slices don't exist before the run.
 */
export function pauseChoices(entry: PipelineEntry, to: string): PipelineStepEntry[] {
  const stop = to === '' ? entry.steps.length - 1 : entry.steps.findIndex(step => step.id === to);
  return entry.steps.slice(0, Math.max(stop, 0));
}

/**
 * The run request: git inputs as repo paths, the rest as input values, empty ones left out; a
 * git input's base only when it is non-empty and differs from the pipeline's.
 */
export function buildStartRunBody(entry: PipelineEntry, values: Readonly<Record<string, string>>, to: string, pauseAfter = '', bases: Readonly<Record<string, string>> = {}): StartRunBody {
  const inputs: Record<string, string> = {};
  const repos: Record<string, string> = {};
  const overrides: Record<string, string> = {};
  for (const input of entry.inputs) {
    const value = (values[input.name] ?? '').trim();
    if (value !== '') {
      (input.type === 'git' ? repos : inputs)[input.name] = value;
    }
    const base = input.type === 'git' ? (bases[input.name] ?? '').trim() : '';
    if (input.type === 'git' && base !== '' && base !== input.base) {
      overrides[input.name] = base;
    }
  }
  return {
    pipeline: entry.path,
    ...Object.keys(inputs).length > 0 ? { inputs } : {},
    ...Object.keys(repos).length > 0 ? { repos } : {},
    ...Object.keys(overrides).length > 0 ? { bases: overrides } : {},
    ...to !== '' ? { to } : {},
    ...pauseAfter !== '' ? { pauseAfter } : {},
  };
}

/** The New run form's state and its one action. */
export class NewRunForm {
  private readonly entryState = signal<PipelineEntry | undefined>(undefined);
  private readonly valueState = signal<Readonly<Record<string, string>>>({});
  private readonly toState = signal('');
  private readonly pauseState = signal('');
  private readonly pauseHintState = signal<string | undefined>(undefined);
  private readonly errorState = signal<FieldErrors>(NO_ERRORS);
  private readonly startingState = signal(false);
  private readonly baseState = signal<Readonly<Record<string, string>>>({});
  private readonly choiceState = signal<Readonly<Record<string, BranchChoices>>>({});
  /** Per git input: the path its choices are (being) listed for, and its pending timer. */
  private readonly listedPath = new Map<string, string>();
  private readonly pending = new Map<string, unknown>();

  constructor(
    private readonly gateway: StartRunGateway,
    private readonly timer: FormTimer = browserTimer,
  ) {}

  /** Each git input's base, by input name. */
  public get bases(): ReadonlySignal<Readonly<Record<string, string>>> {
    return this.baseState;
  }

  public get entry(): ReadonlySignal<PipelineEntry | undefined> {
    return this.entryState;
  }

  public get values(): ReadonlySignal<Readonly<Record<string, string>>> {
    return this.valueState;
  }

  public get to(): ReadonlySignal<string> {
    return this.toState;
  }

  /** The step to pause after; empty for "don't pause". */
  public get pauseAfter(): ReadonlySignal<string> {
    return this.pauseState;
  }

  /** Why the Pause after choice was reset to "don't pause", until it is chosen again. */
  public get pauseHint(): ReadonlySignal<string | undefined> {
    return this.pauseHintState;
  }

  public get errors(): ReadonlySignal<FieldErrors> {
    return this.errorState;
  }

  public get starting(): ReadonlySignal<boolean> {
    return this.startingState;
  }

  /** Picks a pipeline; values of inputs it doesn't declare are dropped. */
  public select(entry: PipelineEntry): void {
    if (this.entryState.value?.path === entry.path) {
      return;
    }
    const names = new Set(entry.inputs.map(input => input.name));
    this.entryState.value = entry;
    this.valueState.value = Object.fromEntries(Object.entries(this.valueState.value).filter(([name]) => names.has(name)));
    this.toState.value = '';
    this.pauseState.value = '';
    this.pauseHintState.value = undefined;
    this.errorState.value = NO_ERRORS;
    this.baseState.value = defaultBases(entry);
    for (const handle of this.pending.values()) {
      this.timer.clear(handle);
    }
    this.pending.clear();
    this.listedPath.clear();
    this.choiceState.value = {};
    for (const input of entry.inputs) {
      if (input.type === 'git') {
        this.listBranches(input);
      }
    }
  }

  public setValue(name: string, value: string): void {
    this.valueState.value = { ...this.valueState.value, [name]: value };
    const input = this.entryState.value?.inputs.find(i => i.name === name);
    if (input?.type === 'git' && effectivePath(input, this.valueState.value) !== this.listedPath.get(name)) {
      this.timer.clear(this.pending.get(name));
      this.listedPath.set(name, effectivePath(input, this.valueState.value));
      this.setChoices(name, undefined);
      this.pending.set(name, this.timer.set(() => {
        this.pending.delete(name);
        this.listBranches(input);
      }, BRANCH_LIST_DELAY_MS));
    }
  }

  /** Sets a git input's base: any ref git resolves, listed or not. */
  public setBase(name: string, ref: string): void {
    this.baseState.value = { ...this.baseState.value, [name]: ref };
  }

  /** A git input's current base. */
  public baseOf(name: string): string {
    return this.baseState.value[name] ?? '';
  }

  /** The branches a git input's repo offers as a base; undefined until (or unless) they are listed. */
  public branchChoices(name: string): BranchChoices | undefined {
    return this.choiceState.value[name];
  }

  /** Lists the branches of a git input's effective path now; an answer for a path no longer current is dropped. */
  private listBranches(input: InputSpec): void {
    const path = effectivePath(input, this.valueState.value);
    this.listedPath.set(input.name, path);
    if (path === '') {
      this.setChoices(input.name, undefined);
      return;
    }
    const entry = this.entryState.value;
    const current = (): boolean => this.entryState.value === entry && this.listedPath.get(input.name) === path;
    this.gateway.listBranches(path).then(
      branches => {
        if (current()) {
          this.setChoices(input.name, { local: runBranchesLast(branches.local), remote: runBranchesLast(branches.remote) });
        }
      },
      () => {
        if (current()) {
          this.setChoices(input.name, undefined);
        }
      },
    );
  }

  private setChoices(name: string, choices: BranchChoices | undefined): void {
    const next = { ...this.choiceState.value };
    if (choices === undefined) {
      delete next[name];
    } else {
      next[name] = choices;
    }
    this.choiceState.value = next;
  }

  /** Sets `to`; a pause choice it leaves out is reset to "don't pause", with a hint. */
  public setTo(step: string): void {
    this.toState.value = step;
    const chosen = this.pauseState.value;
    if (chosen !== '' && !this.pauseChoices().some(choice => choice.id === chosen)) {
      this.pauseState.value = '';
      this.pauseHintState.value = `Pause after ${chosen} was reset: the run now stops ${step === '' ? 'at the last step' : `after ${step}`}, so it can't pause after ${chosen}.`;
    }
  }

  /** Sets the step to pause after; empty for "don't pause". */
  public setPauseAfter(step: string): void {
    this.pauseState.value = step;
    this.pauseHintState.value = undefined;
  }

  /** The steps the run can pause after, given `to`. */
  public pauseChoices(): PipelineStepEntry[] {
    const entry = this.entryState.value;
    return entry === undefined ? [] : pauseChoices(entry, this.toState.value);
  }

  public missing(): InputSpec[] {
    const entry = this.entryState.value;
    return entry === undefined ? [] : missingInputs(entry, this.valueState.value);
  }

  /** The fields a validation error can land on. */
  public fields(): string[] {
    const inputs = this.entryState.value?.inputs ?? [];
    return ['pipeline', 'to', 'pauseAfter', ...inputs.map(fieldOf), ...inputs.filter(input => input.type === 'git').map(input => baseFieldOf(input.name))];
  }

  /** Starts the run; its id, or undefined when it was refused (the errors say why). */
  public async start(): Promise<string | undefined> {
    const entry = this.entryState.value;
    if (entry === undefined || !entry.valid || this.missing().length > 0) {
      return undefined;
    }
    this.startingState.value = true;
    try {
      const started = await this.gateway.startRun(buildStartRunBody(entry, this.valueState.value, this.toState.value, this.pauseState.value, this.baseState.value));
      this.errorState.value = NO_ERRORS;
      return started.runId;
    } catch (error) {
      this.errorState.value = error instanceof ApiFailure ? error.onFields(this.fields()) : { byField: new Map(), general: [String(error)] };
      return undefined;
    } finally {
      this.startingState.value = false;
    }
  }
}
