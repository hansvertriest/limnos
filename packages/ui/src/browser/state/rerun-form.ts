/**
 * @mechanic rerun-form
 * @responsibility Own the Reforge / Patch form: build the rerun request, keep its preview current and launch it.
 * @hides A form controller. Hides building the rerun request from the point, mode, pipeline source (snapshot, current files, a file or a folder), input overrides, `to`, `pauseAfter` and extra context (text plus attached files), asking planRerun for a preview whenever the request changes (debounced, stale answers dropped), the Pause after choices (taken from the latest preview: the nodes it will execute, at step and slice level, in run order, "don't pause" first and the default), putting validation errors on their fields, and launching. Reuse, patch, warnings and the pause point shown are exactly the preview's; it predicts nothing.
 * @interface openRerun(parent, from?, mode) → form state { request, preview, errors, launching }; set(field, value) (`pauseAfter` included); pauseChoices() → from the current preview, empty before one; canLaunch (only when the preview answers the current form); launch() → new run id; rerunCommandLine(parent, draft) → the equivalent `limnos rerun` arguments (`--pause-after` included).
 * @dependsOn ui-api-client, ui-api-contract, rerun-preview-result, validation-error
 * @rejected Working out reuse in the browser from the node order (the mockup's stopgap): it is wrong for patch and misses fingerprint warnings, and r17 forbids it.
 * @invariant The preview shown is the answer to the latest request only; an older answer arriving late is dropped.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal, Signal } from '@preact/signals';
import { ApiFailure, NO_ERRORS } from '../api/ui-api-client';
import type { FieldErrors } from '../api/ui-api-client';
import type { RerunBody, RerunMode, RerunPreview, StartedRun } from '../../contract/ui-api-contract';

/** Which pipeline the rerun uses: the parent's snapshot, the files on disk now, another file, or a folder laid out like a snapshot (a suggested pipeline). */
export type PipelineSource = 'snapshot' | 'current' | 'file' | 'folder';

/** What the user has filled in. Empty strings mean "not given". */
export interface RerunDraft {
  /** The point in user form: `plan`, `build:02`. */
  readonly from: string;
  readonly mode: RerunMode;
  readonly source: PipelineSource;
  /** The other pipeline file, when `source` is `file`. */
  readonly pipelineFile: string;
  /** The pipeline folder, relative to the project root, when `source` is `folder`. */
  readonly pipelineDir: string;
  /** Overrides of file and text inputs by name. */
  readonly inputs: Readonly<Record<string, string>>;
  readonly to: string;
  /** The node to pause after in user form (`plan`, `build:02`); empty for "don't pause". */
  readonly pauseAfter: string;
  /** The extra context note. */
  readonly note: string;
  /** Extra context files to upload. */
  readonly files: readonly File[];
}

/** What the preview pane shows. */
export type PreviewState =
  | { readonly kind: 'waiting'; readonly reason: string }
  | { readonly kind: 'loading'; readonly last?: RerunPreview }
  | { readonly kind: 'ready'; readonly preview: RerunPreview }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'error'; readonly message: string };

/** The server calls the form makes (a slice of ui-api-client). */
export interface RerunGateway {
  planRerun(runId: string, body: RerunBody, files: readonly File[]): Promise<RerunPreview>;
  rerun(runId: string, body: RerunBody, files: readonly File[]): Promise<StartedRun>;
}

/** How long the form waits after the last change before it asks for a new preview. */
export const PREVIEW_DELAY_MS = 350;

export const PATCH_NEEDS_CONTEXT = 'Patch needs extra context: say what should change, or attach a file.';

/** A new draft: the parent's snapshot, no overrides, no extra context. */
export function initialDraft(from: string, mode: RerunMode = 'reforge'): RerunDraft {
  return { from, mode, source: 'snapshot', pipelineFile: '', pipelineDir: '', inputs: {}, to: '', pauseAfter: '', note: '', files: [] };
}

/** The point a node reruns from, in user form: `build/02-auth-api/implement` → `build:02`, `plan` → `plan`. */
export function pointOf(path: string): string {
  const [step = path, slice] = path.split('/');
  if (slice === undefined) {
    return step;
  }
  const position = /^(\d+)-/.exec(slice)?.[1];
  return `${step}:${position ?? slice}`;
}

/** The wire body of a draft; files travel separately as uploads. */
export function buildRerunBody(draft: RerunDraft): RerunBody {
  const inputs = Object.fromEntries(Object.entries(draft.inputs).filter(([, value]) => value.trim() !== '').map(([name, value]) => [name, value.trim()]));
  const note = draft.note.trim();
  const pipeline = draft.pipelineFile.trim();
  const pipelineDir = draft.pipelineDir.trim();
  return {
    from: draft.from,
    mode: draft.mode,
    ...draft.source === 'snapshot' ? { snapshot: true } : {},
    ...draft.source === 'file' && pipeline !== '' ? { pipeline } : {},
    ...draft.source === 'folder' && pipelineDir !== '' ? { pipelineDir } : {},
    ...Object.keys(inputs).length > 0 ? { inputs } : {},
    ...draft.to !== '' ? { to: draft.to } : {},
    ...draft.pauseAfter !== '' ? { pauseAfter: draft.pauseAfter } : {},
    ...note !== '' ? { contextTexts: [note] } : {},
  };
}

/**
 * The `limnos rerun` arguments that do what the draft does (after `limnos rerun`). A long note is
 * shortened; `contextFile` stands in for the note when the note is that file's text unchanged.
 */
export function rerunCommandLine(runId: string, draft: RerunDraft, contextFile?: string): string {
  const parts = [runId, `--from ${draft.from}`];
  if (draft.mode === 'patch') {
    parts.push('--patch');
  }
  if (draft.source === 'snapshot') {
    parts.push('--snapshot');
  }
  if (draft.source === 'file') {
    parts.push(`--pipeline ${draft.pipelineFile.trim() === '' ? '…' : draft.pipelineFile.trim()}`);
  }
  if (draft.source === 'folder') {
    parts.push(`--pipeline-dir ${draft.pipelineDir.trim() === '' ? '…' : draft.pipelineDir.trim()}`);
  }
  for (const [name, value] of Object.entries(draft.inputs)) {
    if (value.trim() !== '') {
      parts.push(`--input ${name}=${value.trim()}`);
    }
  }
  const note = draft.note.trim();
  if (contextFile !== undefined) {
    parts.push(`--context-file ${shellWord(contextFile)}`);
  } else if (note !== '') {
    parts.push(`--context-text "${note.length > 48 ? `${note.slice(0, 48)}…` : note}"`);
  }
  for (const file of draft.files) {
    parts.push(`--context-file ${file.name}`);
  }
  if (draft.to !== '') {
    parts.push(`--to ${draft.to}`);
  }
  if (draft.pauseAfter !== '') {
    parts.push(`--pause-after ${draft.pauseAfter}`);
  }
  return parts.join(' ');
}

/** One Pause after choice: the target in user form and how the select shows it. */
export interface PauseChoice {
  readonly value: string;
  readonly label: string;
}

const EXECUTES: ReadonlySet<RerunPreview['nodes'][number]['action']> = new Set(['run', 'patch', 'fresh']);

/**
 * The nodes a rerun can pause after, from its preview only (r27): every step and slice with a row
 * the preview executes, in the preview's run order. The last executing step is left out (the run
 * ends or stops there, so there is nothing to pause before); when it is a stack (the final one, or
 * the `to` stack), its last slice is left out too, for the same reason, and its other slices stay. A target the preview
 * accepted but that has no row of its own (a slice of a regenerated list) is kept as a choice.
 */
export function pauseChoices(preview: RerunPreview): PauseChoice[] {
  const choices: PauseChoice[] = [];
  const seen = new Set<string>();
  const add = (value: string, label: string): void => {
    if (!seen.has(value)) {
      seen.add(value);
      choices.push({ value, label });
    }
  };
  const steps: string[] = [];
  for (const node of preview.nodes.filter(n => EXECUTES.has(n.action))) {
    const [step = node.path, slice] = node.path.split('/');
    if (slice === undefined) {
      steps.push(step);
      add(step, node.kind === 'stack' ? `${step} (every slice)` : step);
    } else {
      const id = /^\d+-(.+)$/.exec(slice)?.[1];
      add(pointOf(node.path), id === undefined ? pointOf(node.path) : `${pointOf(node.path)} · ${id}`);
    }
  }
  const last = steps.at(-1);
  const lastSlice = last === undefined ? undefined : choices.filter(choice => choice.value.startsWith(`${last}:`)).at(-1)?.value;
  const kept = choices.filter(choice => choice.value !== last && choice.value !== lastSlice);
  const accepted = preview.pauseAfter;
  return accepted !== undefined && !kept.some(choice => choice.value === accepted) ? [...kept, { value: accepted, label: accepted }] : kept;
}

/** A path as one shell word: quoted only when it needs to be. */
function shellWord(text: string): string {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, '\'\\\'\'')}'`;
}

/** Whether the draft has new extra context (a note or a file). */
export function hasExtraContext(draft: RerunDraft): boolean {
  return draft.note.trim() !== '' || draft.files.length > 0;
}

/** The engine's patch rule, checked before asking: a patch needs at least one new extra context entry. */
export function extraContextProblem(draft: RerunDraft): string | undefined {
  return draft.mode === 'patch' && !hasExtraContext(draft) ? PATCH_NEEDS_CONTEXT : undefined;
}

/** Runs the last scheduled call after a quiet period. */
export class Debouncer {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly delayMs: number) {}

  public schedule(call: () => void): void {
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      call();
    }, this.delayMs);
  }

  public cancel(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

/**
 * The Reforge / Patch form's state and actions. Every change schedules a preview from planRerun;
 * the preview is never worked out in the browser (r17).
 */
export class RerunForm {
  private readonly draftState: Signal<RerunDraft>;
  private readonly previewState = signal<PreviewState>({ kind: 'waiting', reason: '' });
  private readonly errorState = signal<FieldErrors>(NO_ERRORS);
  private readonly launchingState = signal(false);
  private readonly triedState = signal(false);
  private readonly pauseHintState = signal<string | undefined>(undefined);
  /** The draft the shown preview (or its errors) answers; a newer draft makes it stale. */
  private readonly answeredState = signal<RerunDraft | undefined>(undefined);
  private sequence = 0;

  constructor(
    private readonly gateway: RerunGateway,
    public readonly parent: string,
    draft: RerunDraft,
    private readonly inputNames: readonly string[] = [],
    private readonly debouncer: Debouncer = new Debouncer(PREVIEW_DELAY_MS),
  ) {
    this.draftState = signal(draft);
  }

  public get draft(): ReadonlySignal<RerunDraft> {
    return this.draftState;
  }

  public get preview(): ReadonlySignal<PreviewState> {
    return this.previewState;
  }

  public get errors(): ReadonlySignal<FieldErrors> {
    return this.errorState;
  }

  public get launching(): ReadonlySignal<boolean> {
    return this.launchingState;
  }

  /**
   * Whether Launch may be pressed: not while starting, and only once the preview answers the form as
   * it is now, so what launches is what the preview showed. A patch without extra context may be
   * pressed, so the user learns why there is no preview.
   */
  public get canLaunch(): boolean {
    const draft = this.draftState.value;
    return !this.launchingState.value && (this.answeredState.value === draft || extraContextProblem(draft) !== undefined);
  }

  /** The Pause after choices of the shown preview (r27); none before the first one. */
  public pauseChoices(): PauseChoice[] {
    const state = this.previewState.value;
    const preview = state.kind === 'ready' ? state.preview : state.kind === 'loading' ? state.last : undefined;
    return preview === undefined ? [] : pauseChoices(preview);
  }

  /** Why the Pause after choice was reset to "don't pause", until it is chosen again. */
  public get pauseHint(): ReadonlySignal<string | undefined> {
    return this.pauseHintState;
  }

  /** The patch rule's message once the user tried to launch without extra context. */
  public get contextProblem(): string | undefined {
    return this.triedState.value ? extraContextProblem(this.draftState.value) : undefined;
  }

  /** The fields a validation error can land on. */
  public get fields(): readonly string[] {
    return ['from', 'to', 'pauseAfter', 'mode', 'pipeline', 'pipelineDir', 'snapshot', 'extraContext', 'inputs', ...this.inputNames.map(name => `inputs.${name}`)];
  }

  public set<K extends keyof RerunDraft>(field: K, value: RerunDraft[K]): void {
    this.update({ ...this.draftState.value, [field]: value });
    if (field === 'mode') {
      this.triedState.value = false;
    }
    if (field === 'pauseAfter') {
      this.pauseHintState.value = undefined;
    }
  }

  public setInput(name: string, value: string): void {
    this.update({ ...this.draftState.value, inputs: { ...this.draftState.value.inputs, [name]: value } });
  }

  public addFiles(files: readonly File[]): void {
    this.update({ ...this.draftState.value, files: [...this.draftState.value.files, ...files] });
  }

  public removeFile(index: number): void {
    this.update({ ...this.draftState.value, files: this.draftState.value.files.filter((_, k) => k !== index) });
  }

  /** Asks for a preview now (on open, or after "try again"). */
  public refresh(): void {
    this.debouncer.cancel();
    void this.ask();
  }

  /** Starts the rerun; the new run's id, or undefined when it was refused (the errors say why). */
  public async launch(): Promise<string | undefined> {
    this.triedState.value = true;
    const draft = this.draftState.value;
    const problem = extraContextProblem(draft);
    if (problem !== undefined) {
      this.errorState.value = { byField: new Map([['extraContext', [{ code: 'invalid-value', path: 'extraContext', message: problem }]]]), general: [] };
      return undefined;
    }
    this.debouncer.cancel();
    this.sequence += 1;
    this.launchingState.value = true;
    try {
      const started = await this.gateway.rerun(this.parent, buildRerunBody(draft), draft.files);
      return started.runId;
    } catch (error) {
      this.errorState.value = this.toErrors(error);
      return undefined;
    } finally {
      this.launchingState.value = false;
    }
  }

  /** Stops pending previews (the form closed). */
  public dispose(): void {
    this.debouncer.cancel();
    this.sequence += 1;
  }

  private update(draft: RerunDraft): void {
    this.draftState.value = draft;
    this.debouncer.schedule(() => void this.ask());
  }

  private async ask(): Promise<void> {
    const draft = this.draftState.value;
    const sequence = ++this.sequence;
    const problem = extraContextProblem(draft);
    if (problem !== undefined) {
      this.errorState.value = NO_ERRORS;
      this.previewState.value = { kind: 'waiting', reason: 'Add extra context to see what the patch would do.' };
      return;
    }
    const last = this.previewState.value;
    this.previewState.value = { kind: 'loading', ...last.kind === 'ready' ? { last: last.preview } : last.kind === 'loading' && last.last !== undefined ? { last: last.last } : {} };
    try {
      const preview = await this.gateway.planRerun(this.parent, buildRerunBody(draft), draft.files);
      if (sequence === this.sequence) {
        this.errorState.value = NO_ERRORS;
        this.previewState.value = { kind: 'ready', preview };
        this.answeredState.value = draft;
      }
    } catch (error) {
      if (sequence === this.sequence) {
        if (this.resetPause(draft, error)) {
          return;
        }
        this.answeredState.value = draft;
        this.errorState.value = this.toErrors(error);
        this.previewState.value = error instanceof ApiFailure && error.status === 422 ? { kind: 'invalid' } : { kind: 'error', message: error instanceof Error ? error.message : String(error) };
      }
    }
  }

  /**
   * A changed point or `to` that leaves the chosen pause target out: the engine refuses it on
   * `pauseAfter`, so the choice goes back to "don't pause" with a hint and the preview is asked
   * again. True when it did so.
   */
  private resetPause(draft: RerunDraft, error: unknown): boolean {
    if (draft.pauseAfter === '' || !(error instanceof ApiFailure) || !error.onFields(this.fields).byField.has('pauseAfter')) {
      return false;
    }
    this.pauseHintState.value = `Pause after ${draft.pauseAfter} was reset: with this point and \`to\` the rerun doesn't run it.`;
    this.draftState.value = { ...draft, pauseAfter: '' };
    void this.ask();
    return true;
  }

  private toErrors(error: unknown): FieldErrors {
    return error instanceof ApiFailure ? error.onFields(this.fields) : { byField: new Map(), general: [String(error)] };
  }
}
