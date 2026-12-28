/**
 * @mechanic new-run-form
 * @responsibility Own the New run form: build a run request from a pipeline's declared inputs and start it.
 * @hides A form controller. Hides which inputs are required (no value and no default), splitting values into inputs (file, text) and repo paths (git), leaving out empty values so the engine applies its defaults, the Pause after choices (the pipeline's top-level steps in run order up to `to`, a stack as a whole since its slices don't exist yet, "don't pause" first and the default), and putting the server's validation errors on their fields (`pauseAfter` included).
 * @interface new NewRunForm(gateway); select(entry); setValue(name, value); setTo(step); setPauseAfter(step | none); pauseChoices(); missing(); start() → new run id or undefined.
 * @dependsOn ui-api-client, ui-api-contract, validation-error
 * @rejected Validating paths or repos in the browser: the engine's input binder already does, and its errors come back on the same fields.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { ApiFailure, NO_ERRORS } from '../api/ui-api-client';
import type { FieldErrors } from '../api/ui-api-client';
import type { InputSpec, PipelineEntry, PipelineStepEntry, StartRunBody, StartedRun } from '../../contract/ui-api-contract';

/** The server call the form makes (a slice of ui-api-client). */
export interface StartRunGateway {
  startRun(body: StartRunBody): Promise<StartedRun>;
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

/** The run request: git inputs as repo paths, the rest as input values, empty ones left out. */
export function buildStartRunBody(entry: PipelineEntry, values: Readonly<Record<string, string>>, to: string, pauseAfter = ''): StartRunBody {
  const inputs: Record<string, string> = {};
  const repos: Record<string, string> = {};
  for (const input of entry.inputs) {
    const value = (values[input.name] ?? '').trim();
    if (value !== '') {
      (input.type === 'git' ? repos : inputs)[input.name] = value;
    }
  }
  return {
    pipeline: entry.path,
    ...Object.keys(inputs).length > 0 ? { inputs } : {},
    ...Object.keys(repos).length > 0 ? { repos } : {},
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

  constructor(private readonly gateway: StartRunGateway) {}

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
  }

  public setValue(name: string, value: string): void {
    this.valueState.value = { ...this.valueState.value, [name]: value };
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
    return ['pipeline', 'to', 'pauseAfter', ...(this.entryState.value?.inputs ?? []).map(fieldOf)];
  }

  /** Starts the run; its id, or undefined when it was refused (the errors say why). */
  public async start(): Promise<string | undefined> {
    const entry = this.entryState.value;
    if (entry === undefined || !entry.valid || this.missing().length > 0) {
      return undefined;
    }
    this.startingState.value = true;
    try {
      const started = await this.gateway.startRun(buildStartRunBody(entry, this.valueState.value, this.toState.value, this.pauseState.value));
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
