/**
 * @mechanic rerun-preview
 * @responsibility Answer what a rerun request would do, without creating a run: per node reuse, run, patch or fresh, the expected restacks, and the fingerprint warnings of the reused nodes.
 * @hides A service behind engine-api's planRerun. Hides that the preview is rerun-planner's plan (through the same checks `rerun` runs) plus a dry walk of the reuse phase through the real pipeline-runner, wired to a scratch store, a scratch event bus and a scratch workspace outside the runs folder (detached worktrees, no branches), stopping before the first node that would execute; all scratch is removed afterwards, also on error. Because it uses the one real walker, its warnings are exactly the ones the real rerun records. Nodes inside a stack whose slicer runs again are flagged as depending on a regenerated slice list. In a patch, each row's action is the planner's treatment (patch or fresh), and the commits to replay per repo are read from the parent's repos (the patched nodes' recorded commit ranges, up to `to`). A checked pause target marks the row the run pauses after, chosen by pause-target. Each row that runs again carries its extra-context selection from extra-context-targeting (against the slice lists the rows show; on a regenerated slice list the row is flagged, not guessed), and inherited entries whose target matches nothing in the pipeline used are reported as a warning.
 * @interface preview(rerun request) → rerun-preview-result (with the pause target and the row it pauses after), or the same validation errors that rerun would return.
 * @dependsOn pipeline-runner, run-store, event-bus, engine-event, rerun-plan, run-request, rerun-preview-result, validation-error, pipeline, step-run, extra-context, extra-context-targeting, input-binder, git-client, step-path-codec, pause-target
 * @rejected Computing reuse warnings a second way for the preview (resolving context from git trees): two code paths that can disagree, so the UI would promise warnings the rerun doesn't give. Also rejected: a structural-only preview, which hides the 'earlier step changed' warnings until money is spent.
 * @invariant Creates nothing in `runs/`, no branch in the user's repos, and leaves no worktree behind.
 */
import type { EventSource } from '../events/event-bus.js';
import type { GitClientFactory } from '../git/git-client.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { BoundExtraContext } from '../run/extra-context.js';
import type { RerunRequest } from '../run/run-request.js';
import type { StepRun } from '../run/step-run.js';
import type { BoundRequest } from '../inputs/input-binder.js';
import { pauseTarget } from '../runner/pause-target.js';
import type { PipelineRunner, RerunOptions } from '../runner/pipeline-runner.js';
import type { RunStore } from '../store/run-store.js';
import { extraContextTargeting } from '../context/extra-context-targeting.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { Checked } from '../validation/validation-error.js';
import type { NodeTreatments, RerunPlan } from './rerun-plan.js';
import type { PreviewAction, PreviewExtraContext, PreviewNode, PreviewReplay, PreviewWarning, RerunPreview } from './rerun-preview-result.js';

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
    private readonly git: GitClientFactory,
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
      const replay = plan.mode === 'patch' ? await this.replays(plan, pipeline, to) : undefined;
      const rowsOf = rows(pipeline, nodes, plan.treatments, new Set(plan.reused.keys()), to, new Map(warnings.flatMap(w => w.path !== undefined ? [[w.path, w.warning]] : [])));
      const pauseAfter = plan.pauseAfter;
      const mark = pauseAfter !== undefined ? pauseTarget.row(pauseAfter, rowsOf.map(row => row.path)) : undefined;
      return {
        ok: true,
        value: {
          parent: plan.parent.id,
          mode: plan.mode,
          from: plan.from,
          ...to !== undefined ? { to } : {},
          ...pauseAfter !== undefined ? { pauseAfter } : {},
          pipeline: { name: pipeline.name, file: rerun.pipelineFile, snapshot: plan.snapshot },
          nodes: withExtraContext(pipeline, plan.extraContext, rowsOf.map(row => row.path === mark ? { ...row, pausesAfter: true } : row)),
          restore: plan.restore,
          ...replay !== undefined ? { replay } : {},
          extraContext: plan.extraContext.map(previewEntry),
          warnings: warnings.map(w => w.warning.message),
        },
      };
    } finally {
      await scratch.dispose();
    }
  }

  /**
   * In a patch: per repo, the parent commits each patched node up to `to` will replay, read from
   * the parent's repo (its run branches share the source repo's objects).
   */
  private async replays(plan: RerunPlan, pipeline: Pipeline, to: string | undefined): Promise<Record<string, PreviewReplay[]>> {
    const last = to !== undefined ? pipeline.steps.findIndex(step => step.id === to) : undefined;
    const sources = new Map(plan.repos.map(repo => [repo.name, repo.path]));
    const replay: Record<string, PreviewReplay[]> = {};
    for (const previous of plan.treatments.previousResults()) {
      const top = previous.path.split('/')[0] ?? previous.path;
      if (last !== undefined && pipeline.steps.findIndex(step => step.id === top) > last) {
        continue;
      }
      for (const [repo, range] of Object.entries(previous.commits)) {
        const source = sources.get(repo);
        if (source === undefined) {
          continue;
        }
        const commits = await this.git(source).commitsBetween(range.from, range.to);
        if (commits.length > 0) {
          (replay[repo] ??= []).push({ path: previous.path, commits });
        }
      }
    }
    return replay;
  }
}

/** One row per node of the dry walk, in run order: reused, or what the rerun does with it after the point. */
function rows(pipeline: Pipeline, nodes: readonly StepRun[], treatments: NodeTreatments, reused: ReadonlySet<string>, to: string | undefined, warnings: ReadonlyMap<string, PreviewWarning>): PreviewNode[] {
  const index = new Map(pipeline.steps.map((step, i) => [step.id, i]));
  const last = to !== undefined ? index.get(to) : undefined;
  return nodes.map((node): PreviewNode => {
    const top = node.path.split('/')[0] ?? node.path;
    const after = last !== undefined && (index.get(top) ?? 0) > last;
    const action: PreviewAction = node.status === 'reused' ? 'reuse' : after ? 'skip' : treatmentOf(treatments, node.path);
    const warning = warnings.get(node.path);
    const step = pipeline.steps[index.get(top) ?? -1];
    const regenerated = (action === 'run' || action === 'patch' || action === 'fresh') && node.path === top && step?.kind === 'stack' && !reused.has(step.foreach.slices.step);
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

/** The planner's treatment of a node that runs again, found by step, slice id and sub-step. */
function treatmentOf(treatments: NodeTreatments, path: string): PreviewAction {
  const parsed = stepPathCodec.parseStorage(path);
  return parsed.ok ? treatments.of(parsed.value).treatment : 'run';
}

function previewEntry(entry: BoundExtraContext): PreviewExtraContext {
  const addedBy = entry.addedBy !== undefined ? { addedBy: entry.addedBy } : {};
  const target = entry.target !== undefined ? { target: extraContextTargeting.format(entry.target) } : {};
  return entry.kind === 'text' ? { kind: 'text', ...addedBy, note: entry.note, ...target } : { kind: 'file', ...addedBy, source: entry.source, ...target };
}

/**
 * Each agent row that runs again gets its extra-context selection from extra-context-targeting,
 * against the slice lists the rows show (a regenerated list has no slice rows, so nothing is
 * guessed for it).
 */
function withExtraContext(pipeline: Pipeline, entries: readonly BoundExtraContext[], nodes: readonly PreviewNode[]): PreviewNode[] {
  if (entries.length === 0) {
    return [...nodes];
  }
  const slices = new Map<string, { id: string }[]>();
  for (const node of nodes) {
    const address = extraContextTargeting.addressOf(node.path);
    if (address?.slice !== undefined) {
      const list = slices.get(address.step) ?? [];
      if (!list.some(slice => slice.id === address.slice)) {
        slices.set(address.step, [...list, { id: address.slice }]);
      }
    }
  }
  const order = extraContextTargeting.order(pipeline, slices);
  const indexed = entries.map((entry, index) => ({ index, ...entry.target !== undefined ? { target: entry.target } : {} }));
  return nodes.map((node): PreviewNode => {
    const address = extraContextTargeting.addressOf(node.path);
    if (node.kind !== 'agent' || address === undefined || !RUNS_AGAIN.has(node.action)) {
      return node;
    }
    const selected = extraContextTargeting.select(indexed, address, order);
    return { ...node, extraContext: selected.map(s => ({ entry: s.entry.index, relation: s.relation, ...s.acrossSlices ? { acrossSlices: true as const } : {} })) };
  });
}

const RUNS_AGAIN: ReadonlySet<PreviewAction> = new Set(['run', 'patch', 'fresh']);
