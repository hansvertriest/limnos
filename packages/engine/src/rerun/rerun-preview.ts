/**
 * @mechanic rerun-preview
 * @responsibility Answer what a rerun request would do, without creating a run: per node reuse, run, patch or fresh, the expected restacks, and the fingerprint warnings of the reused nodes.
 * @hides A service behind planRerun. It takes the checked rerun (the planner's plan, bound the same way `rerun` binds it) and does a dry walk of the reuse phase through the real pipeline-runner, wired to a scratch store, a scratch event bus and a scratch workspace (detached worktrees, no branches), stopping before the first node that would execute. It reads the rows from the scratch run's nodes and the warnings from its Warning events, then removes all scratch, also on error.
 * @interface preview(rerun request) → rerun-preview-result, or the same validation errors that rerun would return.
 * @dependsOn pipeline-runner, run-store, event-bus, engine-event, rerun-plan, run-request, rerun-preview-result, validation-error, pipeline, step-run, extra-context
 * @rejected A second way to compute the warnings (context resolved from git trees). Two code paths can disagree, and then the UI promises warnings the rerun doesn't give.
 * @invariant Creates nothing in `runs/`, no branch in the user's repos, and leaves no worktree behind.
 */
import type { EventSource } from '../events/event-bus.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { BoundExtraContext } from '../run/extra-context.js';
import type { RerunRequest } from '../run/run-request.js';
import type { StepRun } from '../run/step-run.js';
import type { BoundRequest } from '../inputs/input-binder.js';
import type { PipelineRunner, RerunOptions } from '../runner/pipeline-runner.js';
import type { RunStore } from '../store/run-store.js';
import type { Checked } from '../validation/validation-error.js';
import type { PreviewAction, PreviewExtraContext, PreviewNode, PreviewWarning, RerunPreview } from './rerun-preview-result.js';

/** A rerun that passed every check: what `rerun` would hand the runner. */
export interface CheckedRerun {
  readonly pipeline: Pipeline;
  readonly bound: BoundRequest;
  readonly to?: string;
  readonly rerun: RerunOptions;
}

/** The checks `rerun` runs, so a preview fails exactly where the rerun would. */
export type RerunChecker = (request: RerunRequest) => Promise<Checked<CheckedRerun>>;

/** A pipeline runner wired to scratch collaborators; `dispose` removes the scratch worktrees and folder. */
export interface ScratchRunner {
  readonly runner: Pick<PipelineRunner, 'create'>;
  readonly store: Pick<RunStore, 'readStepRuns'>;
  readonly events: EventSource;
  dispose(): Promise<void>;
}

/** Builds a fresh scratch runner per preview (Factory), so previews share nothing with real runs. */
export type ScratchRunnerFactory = () => Promise<ScratchRunner>;

export class RerunPreviewer {
  constructor(
    private readonly check: RerunChecker,
    private readonly scratch: ScratchRunnerFactory,
  ) {}

  public async preview(request: RerunRequest): Promise<Checked<RerunPreview>> {
    const checked = await this.check(request);
    if (!checked.ok) {
      return checked;
    }
    const { pipeline, bound, to, rerun } = checked.value;
    const scratch = await this.scratch();
    try {
      const warnings: { path?: string; warning: PreviewWarning }[] = [];
      const stop = scratch.events.subscribe(event => {
        if (event.type === 'Warning') {
          warnings.push({ ...event.path !== undefined ? { path: event.path } : {}, warning: { message: event.message, ...event.changed !== undefined ? { changed: event.changed } : {} } });
        }
      });
      let nodes: StepRun[];
      try {
        const prepared = await scratch.runner.create(pipeline, bound, { ...to !== undefined ? { to } : {}, rerun, dry: true });
        await prepared.execute();
        nodes = await scratch.store.readStepRuns(prepared.runId);
      } finally {
        stop();
      }
      const plan = rerun.plan;
      return {
        ok: true,
        value: {
          parent: plan.parent.id,
          mode: plan.mode,
          from: plan.from,
          ...to !== undefined ? { to } : {},
          pipeline: { name: pipeline.name, file: rerun.pipelineFile, snapshot: plan.snapshot },
          nodes: rows(pipeline, nodes, new Set(plan.reused.keys()), to, new Map(warnings.flatMap(w => w.path !== undefined ? [[w.path, w.warning]] : []))),
          restore: plan.restore,
          extraContext: plan.extraContext.map(previewEntry),
          warnings: warnings.map(w => w.warning.message),
        },
      };
    } finally {
      await scratch.dispose();
    }
  }
}

/** One row per node of the dry walk, in run order: reused, or what the rerun does with it after the point. */
function rows(pipeline: Pipeline, nodes: readonly StepRun[], reused: ReadonlySet<string>, to: string | undefined, warnings: ReadonlyMap<string, PreviewWarning>): PreviewNode[] {
  const index = new Map(pipeline.steps.map((step, i) => [step.id, i]));
  const last = to !== undefined ? index.get(to) : undefined;
  return nodes.map((node): PreviewNode => {
    const top = node.path.split('/')[0] ?? node.path;
    const after = last !== undefined && (index.get(top) ?? 0) > last;
    const action: PreviewAction = node.status === 'reused' ? 'reuse' : after ? 'skip' : 'run';
    const warning = warnings.get(node.path);
    const step = pipeline.steps[index.get(top) ?? -1];
    const regenerated = action === 'run' && node.path === top && step?.kind === 'stack' && !reused.has(step.foreach.slices.step);
    return {
      path: node.path,
      kind: node.kind,
      action,
      ...action === 'reuse' && node.reusedFrom !== undefined ? { reusedFrom: node.reusedFrom } : {},
      ...warning !== undefined ? { warning } : {},
      ...regenerated ? { slicesRegenerated: true } : {},
    };
  });
}

function previewEntry(entry: BoundExtraContext): PreviewExtraContext {
  const addedBy = entry.addedBy !== undefined ? { addedBy: entry.addedBy } : {};
  return entry.kind === 'text' ? { kind: 'text', ...addedBy, note: entry.note } : { kind: 'file', ...addedBy, source: entry.source };
}
