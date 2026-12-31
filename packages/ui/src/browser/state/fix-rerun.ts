/**
 * @mechanic fix-rerun
 * @responsibility Own the Rerun with fixes panel of a run's review: say when it may open, pick the default point from the fixes, take every subject's fix list as editable extra context, require an explicit mode, and launch through the rerun form.
 * @hides A controller over one rerun-form. Hides the gate (the run has ended, the open subject's review is done, the run has at least one fix; the same for a step subject as for a PR), Reforge-only mode (a fix list with a pipeline change: Patch is refused, Reforge is chosen and the form runs with the suggested pipeline folder; a suggested pipeline that couldn't be built blocks launch), the default point (the earliest node any fix concerns, as the server tied it: a code fix's nodes, an output fix's node, a pipeline fix's step; a failed node when the run failed or the node a paused run paused before, in run order, as the point it reruns from), the point choices, loading every fix list of the run (`run-fixes.md`, a section per started step, then per PR) into the note, the subjects (steps and PRs) whose review started but isn't finished, reading the fix lists again without losing the point, mode or note the user chose (a phone's sheet that opens again), holding the point and note until a mode is chosen (no preview before that), the command line (`--context-file <run-fixes.md>` while the note is unedited) and handing an edited note to the full form.
 * @interface rerunGate({status, done, fixes}) → gate; defaultPoint(nodes, fixes, status, pausedBefore?); pointChoices(nodes); new FixRerun(gateway, runId, subject, point, debouncer?, suggest?) → load(), setPoint, setNote, chooseMode, launch() → new run id; its `point`, `mode`, `note`, `fixes`, `allFixes`, `unfinished`, `suggested`, `suggestedPipeline`, `patchBlocked`, `form`, `canLaunch` and `commandLine`; UnfinishedReview; FixNoteHandoff keyed by subject key.
 * @dependsOn rerun-form, ui-api-client, ui-api-contract, review-subject
 * @rejected A second rerun path for fixes: the panel is a front for rerun-form, so preview, launch and validation stay one implementation.
 * @rejected A preselected mode: Reforge and Patch are an equal choice the user makes each time (unless a pipeline change leaves only Reforge).
 * @rejected Patch with a pipeline change: a patched step changes its earlier result, which the old pipeline made; a changed pipeline needs a fresh run from the point.
 * @invariant No preview is asked and nothing can launch until a mode is chosen: by the user, or Reforge when the fixes change the pipeline.
 * @invariant With a suggested pipeline the rerun is a Reforge with `pipelineDir` set to its folder.
 */
import { computed, signal } from '@preact/signals';
import type { ReadonlySignal, Signal } from '@preact/signals';
import { subjectKey } from '../../contract/ui-api-contract';
import type { NodeView, ReviewFix, RerunMode, RunFixes, RunStatus, SubjectRef, SuggestedPipeline } from '../../contract/ui-api-contract';
import { RerunForm, initialDraft, pointOf, rerunCommandLine } from './rerun-form';
import type { Debouncer, RerunGateway } from './rerun-form';

/**
 * What the Rerun with fixes button does now. `running`: off until the run ends. `unfinished`: the
 * review isn't done, so it shows the whole fix list with Finish review instead. `empty`: done
 * without fixes, nothing to rerun with. `ready`: it opens the panel.
 */
export type RerunGate = 'running' | 'unfinished' | 'empty' | 'ready';

export function rerunGate(input: { readonly status: RunStatus | undefined; readonly done: boolean; readonly fixes: number }): RerunGate {
  if (input.status === undefined || input.status === 'running') {
    return 'running';
  }
  if (!input.done) {
    return 'unfinished';
  }
  return input.fixes > 0 ? 'ready' : 'empty';
}

/**
 * The point a rerun with these fixes starts at: the earliest node, in run order, that any fix
 * concerns (its `steps`: a code fix's nodes, an output fix's node, a pipeline fix's step); when the run
 * failed, its failed node counts too; when it paused, the node it paused before (`pausedBefore`),
 * so the point is that one unless a fix points earlier. Undefined when none is known.
 */
export function defaultPoint(nodes: readonly NodeView[], fixes: readonly ReviewFix[], status: RunStatus | undefined, pausedBefore?: string): string | undefined {
  const wanted = new Set(fixes.flatMap(fix => fix.steps.map(step => step.path)));
  const paused = status === 'paused' && pausedBefore !== undefined ? pointOf(pausedBefore) : undefined;
  const index = nodes.findIndex(node => wanted.has(node.path)
    || (status === 'failed' && node.status === 'failed' && node.kind !== 'stack')
    || (paused !== undefined && pointOf(node.path) === paused));
  const node = nodes[index];
  return node === undefined ? paused : pointOf(node.path);
}

/** One point the picker offers: a top-level step or a slice, in run order. */
export interface PointChoice {
  readonly point: string;
  readonly label: string;
}

/** The points a rerun can start at (steps and slices, not sub-steps), in run order. */
export function pointChoices(nodes: readonly NodeView[]): PointChoice[] {
  const seen = new Set<string>();
  const choices: PointChoice[] = [];
  for (const node of nodes) {
    const point = pointOf(node.path);
    if (!seen.has(point)) {
      seen.add(point);
      const slice = node.path.split('/')[1];
      choices.push({ point, label: slice === undefined ? point : `${point} · ${slice.replace(/^\d+-/, '')}` });
    }
  }
  return choices;
}

/** The one-line explanation of each mode, as the panel shows them side by side. */
export const MODE_HINTS: Readonly<Record<RerunMode, string>> = {
  reforge: 'A fresh rerun from the point: those steps run again from scratch, with the fixes as extra context.',
  patch: 'Each step from the point changes its earlier result: it starts from the code it made and applies the fixes.',
};

/** Why Patch is off when the fixes change the pipeline. */
export const PATCH_NEEDS_FRESH_RUN = 'A pipeline change needs a fresh run from the point.';

/** A subject whose review started but isn't finished: its fix list may still grow. */
export interface UnfinishedReview {
  readonly kind: 'step' | 'pr';
  /** The subject key. */
  readonly key: string;
  /** A step's user-form label, a PR's title. */
  readonly name: string;
}

/** The server calls the panel makes: the rerun form's, and every started subject's fix list of the run. */
export interface FixRerunGateway extends RerunGateway {
  getRunFixes(runId: string): Promise<RunFixes>;
}

/** What the panel knows of the fix list's markdown. */
export type FixesLoad =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly fixes: RunFixes }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Carries an edited note from the panel to the full Reforge / Patch form, which opens on another
 * screen with `?fixes=<subject key>`. Without an entry the full form loads `fixes.md` itself.
 */
export class FixNoteHandoff {
  private readonly notes = new Map<string, string>();

  public put(runId: string, subject: string, note: string): void {
    this.notes.set(`${runId}\n${subject}`, note);
  }

  /** The note handed over, once: a later visit loads the file again. */
  public take(runId: string, subject: string): string | undefined {
    const key = `${runId}\n${subject}`;
    const note = this.notes.get(key);
    this.notes.delete(key);
    return note;
  }
}

/** The Rerun with fixes panel, opened from one subject's review (a PR or a step): a front for {@link RerunForm} that starts without a mode. */
export class FixRerun {
  private readonly pointState: Signal<string>;
  private readonly modeState = signal<RerunMode | null>(null);
  private readonly noteState = signal('');
  private readonly fixesState = signal<FixesLoad>({ kind: 'loading' });
  private readonly formState = signal<RerunForm | null>(null);
  private pointPicked = false;
  /** The user changed the note: reading the fix lists again leaves it. */
  private noteTyped = false;
  private readonly canLaunchState = computed(() => {
    const form = this.formState.value;
    const load = this.fixesState.value;
    return form !== null && load.kind === 'ready' && load.fixes.suggestedPipeline?.error === undefined && form.canLaunch;
  });

  constructor(
    private readonly gateway: FixRerunGateway,
    public readonly runId: string,
    /** The subject whose review opened the panel. */
    public readonly subject: SubjectRef,
    point: string,
    private readonly debouncer?: Debouncer,
    /** The default point for a set of fixes (see {@link defaultPoint}); applied to every fix of the run once they load. */
    private readonly suggest?: (fixes: readonly ReviewFix[]) => string | undefined,
  ) {
    this.pointState = signal(point);
  }

  public get point(): ReadonlySignal<string> {
    return this.pointState;
  }

  /** Null until the user picks Reforge or Patch. */
  public get mode(): ReadonlySignal<RerunMode | null> {
    return this.modeState;
  }

  public get note(): ReadonlySignal<string> {
    return this.noteState;
  }

  public get fixes(): ReadonlySignal<FixesLoad> {
    return this.fixesState;
  }

  /** Every logged fix of the run (the steps' and the PRs'), once loaded. */
  public get allFixes(): readonly ReviewFix[] {
    const load = this.fixesState.value;
    return load.kind === 'ready' ? [...load.fixes.steps, ...load.fixes.prs].flatMap(r => r.fixes) : [];
  }

  /** The subject key of the subject that opened the panel: the full form's `?fixes=`. */
  public get subjectKey(): string {
    return subjectKey(this.subject);
  }

  /** The subjects whose review started but isn't finished, once loaded: steps in run order, then PRs. A step never opened isn't one. */
  public get unfinished(): readonly UnfinishedReview[] {
    const load = this.fixesState.value;
    if (load.kind !== 'ready') {
      return [];
    }
    return [
      ...load.fixes.steps.filter(s => s.started && !s.done).map(s => ({ kind: 'step' as const, key: subjectKey({ kind: 'step', path: s.path }), name: s.label })),
      ...load.fixes.prs.filter(r => r.started && !r.done).map(r => ({ kind: 'pr' as const, key: subjectKey({ kind: 'pr', pr: r.pr }), name: r.title })),
    ];
  }

  /** The point suggested for all the run's fixes; undefined before they load or when no fix knows its step. */
  public get suggested(): string | undefined {
    return this.suggest?.(this.allFixes);
  }

  /** The suggested pipeline, once loaded, when a fix changes the pipeline: the rerun is then a Reforge with it. */
  public get suggestedPipeline(): SuggestedPipeline | undefined {
    const load = this.fixesState.value;
    return load.kind === 'ready' ? load.fixes.suggestedPipeline : undefined;
  }

  /** Why Patch can't be picked (the fixes change the pipeline), or undefined. */
  public get patchBlocked(): string | undefined {
    return this.suggestedPipeline === undefined ? undefined : PATCH_NEEDS_FRESH_RUN;
  }

  /** The rerun form, once a mode is chosen: its preview, errors and launching state. */
  public get form(): ReadonlySignal<RerunForm | null> {
    return this.formState;
  }

  public get canLaunch(): boolean {
    return this.canLaunchState.value;
  }

  /** Whether the note is still `fixes.md` as the review wrote it. */
  public get noteEdited(): boolean {
    const load = this.fixesState.value;
    return load.kind !== 'ready' || this.noteState.value.trim() !== load.fixes.markdown.trim();
  }

  /** The `limnos rerun` arguments of what Launch would start (after `limnos rerun`). */
  public get commandLine(): string {
    const form = this.formState.value;
    const pipeline = this.suggestedPipeline;
    const draft = form?.draft.value ?? { ...initialDraft(this.pointState.value), note: this.noteState.value, ...pipeline !== undefined ? { source: 'folder' as const, pipelineDir: pipeline.dir } : {} };
    const load = this.fixesState.value;
    const file = !this.noteEdited && load.kind === 'ready' ? load.fixes.file : undefined;
    const line = rerunCommandLine(this.runId, draft, file);
    return form === null ? line.replace(` --from ${draft.from}`, ` --from ${draft.from} [--patch]`) : line;
  }

  /** Loads every started subject's fix list as the note (unless the user changed it), and moves the point to the earliest step of all of them (unless picked). */
  public async load(): Promise<void> {
    this.fixesState.value = { kind: 'loading' };
    try {
      const fixes = await this.gateway.getRunFixes(this.runId);
      this.fixesState.value = { kind: 'ready', fixes };
      if (!this.noteTyped) {
        this.fillNote(fixes.markdown);
      }
      const suggested = this.suggested;
      if (!this.pointPicked && suggested !== undefined) {
        this.move(suggested);
      }
      if (fixes.suggestedPipeline !== undefined) {
        this.formState.value?.set('pipelineDir', fixes.suggestedPipeline.dir);
        this.formState.value?.set('source', 'folder');
        this.chooseMode('reforge');
      } else if (this.formState.value?.draft.value.source === 'folder') {
        // Read again after the last pipeline fix was removed.
        this.formState.value.set('source', 'snapshot');
      }
    } catch (error) {
      this.fixesState.value = { kind: 'error', message: error instanceof Error ? error.message : String(error) };
    }
  }

  public setPoint(point: string): void {
    this.pointPicked = true;
    this.move(point);
  }

  private move(point: string): void {
    this.pointState.value = point;
    this.formState.value?.set('from', point);
  }

  public setNote(note: string): void {
    this.noteTyped = true;
    this.fillNote(note);
  }

  private fillNote(note: string): void {
    this.noteState.value = note;
    this.formState.value?.set('note', note);
  }

  /** Picks Reforge or Patch (Patch is ignored while {@link patchBlocked}); the first pick creates the form and asks for its preview. */
  public chooseMode(mode: RerunMode): void {
    if (mode === 'patch' && this.patchBlocked !== undefined) {
      return;
    }
    this.modeState.value = mode;
    const form = this.formState.value;
    if (form !== null) {
      form.set('mode', mode);
      return;
    }
    const pipeline = this.suggestedPipeline;
    const draft = { ...initialDraft(this.pointState.value, mode), note: this.noteState.value, ...pipeline !== undefined ? { source: 'folder' as const, pipelineDir: pipeline.dir } : {} };
    const next = new RerunForm(this.gateway, this.runId, draft, [], this.debouncer);
    this.formState.value = next;
    next.refresh();
  }

  /** Starts the rerun: the new run's id, or undefined (no mode yet, or refused: the form's errors say why). */
  public async launch(): Promise<string | undefined> {
    const form = this.formState.value;
    if (form === null || !this.canLaunch) {
      return undefined;
    }
    return form.launch();
  }

  /** Hands an edited note to the full form; true when there was one to hand. */
  public handOff(handoff: FixNoteHandoff): boolean {
    if (!this.noteEdited) {
      return false;
    }
    handoff.put(this.runId, this.subjectKey, this.noteState.value);
    return true;
  }

  public dispose(): void {
    this.formState.value?.dispose();
  }
}
