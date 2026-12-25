/**
 * @mechanic new-run-form
 * @responsibility Own the New run form: build a run request from a pipeline's declared inputs and start it.
 * @hides A form controller. Hides which inputs are required (no value and no default), splitting values into inputs (file, text) and repo paths (git), leaving out empty values so the engine applies its defaults, and putting the server's validation errors on their fields.
 * @interface new NewRunForm(gateway); select(entry); setValue(name, value); setTo(step); missing(); start() → new run id or undefined.
 * @dependsOn ui-api-client, ui-api-contract, validation-error
 * @rejected Validating paths or repos in the browser: the engine's input binder already does, and its errors come back on the same fields.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { ApiFailure, NO_ERRORS } from '../api/ui-api-client';
import type { FieldErrors } from '../api/ui-api-client';
import type { InputSpec, PipelineEntry, StartRunBody, StartedRun } from '../../contract/ui-api-contract';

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

/** The run request: git inputs as repo paths, the rest as input values, empty ones left out. */
export function buildStartRunBody(entry: PipelineEntry, values: Readonly<Record<string, string>>, to: string): StartRunBody {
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
  };
}

/** The New run form's state and its one action. */
export class NewRunForm {
  private readonly entryState = signal<PipelineEntry | undefined>(undefined);
  private readonly valueState = signal<Readonly<Record<string, string>>>({});
  private readonly toState = signal('');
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
    this.errorState.value = NO_ERRORS;
  }

  public setValue(name: string, value: string): void {
    this.valueState.value = { ...this.valueState.value, [name]: value };
  }

  public setTo(step: string): void {
    this.toState.value = step;
  }

  public missing(): InputSpec[] {
    const entry = this.entryState.value;
    return entry === undefined ? [] : missingInputs(entry, this.valueState.value);
  }

  /** The fields a validation error can land on. */
  public fields(): string[] {
    return ['pipeline', 'to', ...(this.entryState.value?.inputs ?? []).map(fieldOf)];
  }

  /** Starts the run; its id, or undefined when it was refused (the errors say why). */
  public async start(): Promise<string | undefined> {
    const entry = this.entryState.value;
    if (entry === undefined || !entry.valid || this.missing().length > 0) {
      return undefined;
    }
    this.startingState.value = true;
    try {
      const started = await this.gateway.startRun(buildStartRunBody(entry, this.valueState.value, this.toState.value));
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
