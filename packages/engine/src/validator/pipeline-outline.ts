/** @mechanic pipeline-validator */
import { SUMMARY_OUTPUT } from '../schema/pipeline-schema.js';
import type { PipelineDraft, StackStep, StepDefinition, SubStepDefinition } from '../schema/pipeline-schema.js';
import type { TemplatePosition } from '../template/template-engine.js';
import { formatYamlPath } from '../validation/validation-error.js';
import type { PathSegment } from '../validation/validation-error.js';

/** One step of a pipeline, top-level or inside a stack, with what it can see. */
export interface OutlineEntry {
  readonly step: StepDefinition | SubStepDefinition;
  readonly segments: readonly PathSegment[];
  /** The YAML path of the step, e.g. `steps[2].steps[0]`. */
  readonly path: string;
  /** The stack this step belongs to, if any. */
  readonly stack?: StackStep;
  /** Steps that finish before this one, with their output names. */
  readonly visible: ReadonlyMap<string, ReadonlySet<string>>;
  /** The order of this step in a depth-first walk of the pipeline. */
  readonly order: number;
}

/** A read-only index of a pipeline draft that the check rules share. */
export class PipelineOutline {
  public readonly entries: readonly OutlineEntry[];
  public readonly repos: ReadonlySet<string>;
  public readonly valueInputs: ReadonlySet<string>;
  /** First entry per step id (duplicates are reported by their own rule). */
  public readonly byId: ReadonlyMap<string, OutlineEntry>;

  constructor(public readonly draft: PipelineDraft) {
    const inputs = Object.values(draft.inputs);
    this.repos = new Set(inputs.filter(i => i.type === 'git').map(i => i.name));
    this.valueInputs = new Set(inputs.filter(i => i.type !== 'git').map(i => i.name));
    this.entries = this.walk(draft);
    const byId = new Map<string, OutlineEntry>();
    for (const entry of this.entries) {
      if (!byId.has(entry.step.id)) {
        byId.set(entry.step.id, entry);
      }
    }
    this.byId = byId;
  }

  /** The output names a step exposes to later steps; a stack exposes its sub-steps' outputs. */
  public static outputsOf(step: StepDefinition | SubStepDefinition): ReadonlySet<string> {
    if (step.kind === 'stack') {
      return new Set(step.steps.flatMap(sub => [...PipelineOutline.outputsOf(sub)]));
    }
    const names = step.outputs.map(o => o.name);
    return new Set(step.kind === 'agent' ? [...names, SUMMARY_OUTPUT] : names);
  }

  public templatePosition(entry: OutlineEntry): TemplatePosition {
    return { inputs: this.valueInputs, repos: this.repos, steps: entry.visible, inStack: entry.stack !== undefined };
  }

  private walk(draft: PipelineDraft): OutlineEntry[] {
    const entries: OutlineEntry[] = [];
    const before = new Map<string, ReadonlySet<string>>();
    draft.steps.forEach((step, i) => {
      const segments = ['steps', i];
      entries.push({ step, segments, path: formatYamlPath(segments), visible: new Map(before), order: entries.length });
      if (step.kind === 'stack') {
        const inSlice = new Map(before);
        step.steps.forEach((sub, j) => {
          const subSegments = [...segments, 'steps', j];
          entries.push({ step: sub, segments: subSegments, path: formatYamlPath(subSegments), stack: step, visible: new Map(inSlice), order: entries.length });
          inSlice.set(sub.id, PipelineOutline.outputsOf(sub));
        });
      }
      before.set(step.id, PipelineOutline.outputsOf(step));
    });
    return entries;
  }
}
