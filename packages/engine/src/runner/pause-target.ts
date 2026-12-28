/**
 * @mechanic pause-target
 * @responsibility Decide whether a pause-after target is valid for a run, and whether a node that just finished reaches it.
 * @hides A small value module. Hides parsing the user form `step[:slice]` through step-path-codec, the ordering of a run's nodes at the granularity a target can name (a top-level step, a whole stack, one slice of a stack), what 'before `to`' and 'at or after `from`' mean when one side is a stack and the other a slice of it, that a slice can be named before the slice list exists (accepted at creation, located once the stack knows its list), and matching a finished node's storage path to a target by slice index or id.
 * @interface check(pauseAfter, pipeline, { from?, to?, slices? }) → the target (canonical user form) | validation-error[] on the `pauseAfter` path; reached(target, finished node's step-path) → whether the run should pause before its next node; locate(target, slice list) → found | missing.
 * @dependsOn step-path-codec, step-path, pipeline, slice, validation-error, pause-request
 * @rejected Checking the target where it is used (startRun, rerun-planner, the runner): three copies of the stack/slice ordering rules, and the preview would accept targets the run rejects. Also rejected: resolving the target to a storage path at creation, which a new run cannot do because its slice list doesn't exist yet.
 */
import type { Pipeline } from '../pipeline/pipeline.js';
import type { Slice } from '../schema/pipeline-schema.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { NodePath, SliceSelector, StepPath } from '../step-path/step-path.js';
import type { Checked, ValidationError, ValidationErrorCode } from '../validation/validation-error.js';

/** What a target is checked against. */
export interface TargetBounds {
  /** A rerun's point, resolved (a slice has its position in the reused list). */
  readonly from?: NodePath;
  /** The top-level step the run stops after. */
  readonly to?: string;
  /** A stack whose slice list is known already (a rerun from one of its slices reuses it). */
  readonly slices?: { readonly stack: string; readonly list: readonly Pick<Slice, 'id'>[] };
}

/** Where a target's slice is in a stack's list: found, missing, or the target names no slice of this stack. */
export type TargetLocation = 'found' | 'missing' | 'elsewhere';

const PATH = 'pauseAfter';

export class PauseTarget {
  /** The target in canonical user form, or why it can't be paused after. */
  public check(pauseAfter: string, pipeline: Pick<Pipeline, 'name' | 'steps'>, bounds: TargetBounds = {}): Checked<string> {
    const parsed = stepPathCodec.parse(pauseAfter);
    if (!parsed.ok) {
      return { ok: false, errors: parsed.errors.map(e => ({ ...e, path: PATH })) };
    }
    const target = parsed.value;
    const text = stepPathCodec.format(target, 'user');
    if (target.subStep !== undefined) {
      return fail('invalid-step-path', `\`${text}\`: pause after a step or a slice (\`<step>[:<slice>]\`), not after a sub-step`);
    }
    const index = pipeline.steps.findIndex(step => step.id === target.step);
    const step = pipeline.steps[index];
    if (step === undefined) {
      return fail('unknown-step', `\`${target.step}\` is not a top-level step of ${pipeline.name}`);
    }
    if (target.slice !== undefined && step.kind !== 'stack') {
      return fail('invalid-step-path', `\`${text}\`: only a stack step has slices, and \`${step.id}\` is a ${step.kind} step`);
    }
    let sliceIndex: number | undefined;
    if (target.slice !== undefined && bounds.slices?.stack === target.step) {
      const resolved = stepPathCodec.resolve(target, bounds.slices.list);
      if (!resolved.ok) {
        return { ok: false, errors: resolved.errors.map(e => ({ ...e, path: PATH, message: `\`${text}\`: ${e.message}` })) };
      }
      sliceIndex = resolved.value.slice?.index;
    }
    // Without `to` the run stops after its last step, so that step is the run's end the same way.
    const last = pipeline.steps.at(-1)?.id;
    const end = bounds.to ?? last;
    const named = bounds.to !== undefined ? `\`to\` (\`${bounds.to}\`)` : `the last step (\`${last}\`)`;
    if (end !== undefined) {
      const to = pipeline.steps.findIndex(s => s.id === end);
      if (to >= 0 && index > to) {
        return fail('invalid-value', `\`${text}\` comes after ${named}: the run stops before it`);
      }
      const lastSlice = target.slice !== undefined && sliceIndex !== undefined && sliceIndex === bounds.slices?.list.length;
      if (index === to && (target.slice === undefined || lastSlice)) {
        const what = target.slice === undefined ? `is ${named}` : `is the last slice of ${named}`;
        return fail('invalid-value', `\`${text}\` ${what}: the run stops after it, so there is nothing to pause before`);
      }
    }
    const from = bounds.from;
    if (from !== undefined) {
      const point = pipeline.steps.findIndex(s => s.id === from.step);
      const before = index < point
        || (index === point && from.slice !== undefined && target.slice !== undefined && (sliceIndex ?? Infinity) < from.slice.index);
      if (before) {
        return fail('invalid-value', `\`${text}\` comes before the rerun point \`${stepPathCodec.format(from, 'user')}\`: it is reused, not run`);
      }
    }
    return { ok: true, value: text };
  }

  /** Whether the node that just finished (storage form) is the one the target names. */
  public reached(target: string, finished: string): boolean {
    const wanted = parseTarget(target);
    const node = stepPathCodec.parseStorage(finished);
    if (wanted === undefined || !node.ok || node.value.step !== wanted.step || node.value.subStep !== undefined) {
      return false;
    }
    const slice = node.value.slice;
    if (wanted.slice === undefined || slice === undefined) {
      return wanted.slice === undefined && slice === undefined;
    }
    return matches(wanted.slice, slice);
  }

  /** Once a stack knows its slice list: whether the slice the target names is in it. */
  public locate(target: string, stack: string, slices: readonly Pick<Slice, 'id'>[]): TargetLocation {
    const wanted = parseTarget(target);
    if (wanted?.slice === undefined || wanted.step !== stack) {
      return 'elsewhere';
    }
    return stepPathCodec.resolve(wanted, slices).ok ? 'found' : 'missing';
  }

  /**
   * The row of a preview (nodes in storage form, run order) the run pauses after: the step's
   * own row, or for a slice its last sub-node, or the stack's row when its slices have no rows.
   */
  public row(target: string, paths: readonly string[]): string | undefined {
    const wanted = parseTarget(target);
    if (wanted === undefined) {
      return undefined;
    }
    const stack = paths.find(path => path === wanted.step);
    const selector = wanted.slice;
    if (selector === undefined) {
      return stack;
    }
    const inSlice = paths.filter(path => {
      const node = stepPathCodec.parseStorage(path);
      return node.ok && node.value.step === wanted.step && node.value.slice !== undefined && matches(selector, node.value.slice);
    });
    return inSlice.at(-1) ?? stack;
  }
}

function parseTarget(target: string): StepPath | undefined {
  const parsed = stepPathCodec.parse(target);
  return parsed.ok ? parsed.value : undefined;
}

function matches(selector: SliceSelector, slice: { readonly index: number; readonly id: string }): boolean {
  return 'index' in selector ? selector.index === slice.index : selector.id === slice.id;
}

function fail(code: ValidationErrorCode, message: string): Checked<string> {
  const error: ValidationError = { code, path: PATH, message };
  return { ok: false, errors: [error] };
}

/** The one instance the engine shares. */
export const pauseTarget: PauseTarget = new PauseTarget();
