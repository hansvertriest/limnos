/**
 * @mechanic extra-context-targeting
 * @responsibility Decide, for one node, which of a run's extra-context entries it receives and in which relation: run-wide, its own, or fixed in an earlier node.
 * @hides A pure engine module (no I/O). Hides target containment (a stack step contains all its nodes, a slice contains its sub-steps, a node contains itself), the run order between two addresses (top-level step order from the pipeline, slice order from the stack's slice list by slice id, sub-step order inside a slice), leaving out entries whose target is later than the node or matches nothing in this pipeline / slice list, and the order of the result (run-wide, then own, then earlier; each group in the order the entries were added). Also answers how one target relates to a point (before, contains, inside, after), which is what rerun-planner needs to validate a new target against `from` and `to`.
 * @interface order(pipeline, slice lists by stack step) → a node order; relate(target, node, order) → own | earlier | later | unknown; place(target, point, order) → before | same | contains | inside | after | unknown; select(entries, node, order) → ordered list of { entry, relation: run-wide | own | earlier, target, acrossSlices, slice }.
 * @dependsOn extra-context, step-path, step-path-codec, pipeline, slice
 * @rejected Filtering inside context-resolver's extra-context source: the same ordering and containment knowledge would then be written again in rerun-planner (to validate targets against from/to) and rerun-preview (to show what each node gets), and the three drift. Also rejected: the runners (pipeline-runner, stack-runner) pre-filtering the entries into each node's scope: it spreads targeting over two runners and the preview could not reuse it.
 */
import type { DeepReadonly, Pipeline } from '../pipeline/pipeline.js';
import type { ExtraContextEntry, ExtraContextTarget } from '../run/extra-context.js';
import type { Slice, StepDefinition } from '../schema/pipeline-schema.js';
import { stepPathCodec } from '../step-path/step-path-codec.js';
import type { NodePath } from '../step-path/step-path.js';

/** A node or a point in canonical form; the same shape as a target. */
export type NodeAddress = ExtraContextTarget;

/** How a target relates to the node that asks. */
export type TargetRelation = 'own' | 'earlier' | 'later' | 'unknown';

/** Where a target lies relative to a point (`from`, `to`): `contains` = the target contains the point. */
export type TargetPlacement = 'before' | 'same' | 'contains' | 'inside' | 'after' | 'unknown';

/** The slice fields targeting reads: the id orders it, the title (when known) names it. */
export type SliceRef = Pick<Slice, 'id'> & Partial<Pick<Slice, 'title'>>;

/** One entry a node receives. */
export interface SelectedEntry<E extends TargetedEntry = ExtraContextEntry> {
  readonly entry: E;
  readonly relation: 'run-wide' | 'own' | 'earlier';
  readonly target?: ExtraContextTarget;
  /** An earlier entry aimed at another slice of the node's own stack: "the previous PR". */
  readonly acrossSlices: boolean;
  /** The target's slice, when its slice list is known. */
  readonly slice?: SliceRef;
}

/** Anything with an optional target: a stored entry, a bound one, or a preview's. */
export interface TargetedEntry {
  readonly target?: ExtraContextTarget;
}

type Step = DeepReadonly<StepDefinition>;

/**
 * The run order of a pipeline's nodes, with the slice lists known so far. A stack without a
 * known list accepts any slice id but can't order two of its slices.
 */
export class NodeOrder {
  private readonly steps: readonly Step[];
  private readonly slices: ReadonlyMap<string, readonly SliceRef[]>;

  constructor(steps: readonly Step[], slices: ReadonlyMap<string, readonly SliceRef[]>) {
    this.steps = steps;
    this.slices = slices;
  }

  /** Whether the address names something in this pipeline and the known slice lists. */
  public exists(address: NodeAddress): boolean {
    const step = this.step(address.step);
    if (step === undefined) {
      return false;
    }
    if (address.slice === undefined) {
      return address.subStep === undefined;
    }
    if (step.kind !== 'stack') {
      return false;
    }
    const list = this.slices.get(step.id);
    if (list !== undefined && !list.some(slice => slice.id === address.slice)) {
      return false;
    }
    return address.subStep === undefined || step.steps.some(sub => sub.id === address.subStep);
  }

  /** The kind of node the address names: a command or agent node, or a stack / slice that holds nodes. */
  public kindOf(address: NodeAddress): 'agent' | 'command' | 'group' | undefined {
    if (!this.exists(address)) {
      return undefined;
    }
    const step = this.step(address.step);
    if (step?.kind === 'stack') {
      const sub = address.subStep === undefined ? undefined : step.steps.find(s => s.id === address.subStep);
      return sub?.kind ?? 'group';
    }
    return step?.kind;
  }

  /** The slice an address is in, when its stack's list is known. */
  public sliceOf(address: NodeAddress): SliceRef | undefined {
    return address.slice === undefined ? undefined : this.slices.get(address.step)?.find(slice => slice.id === address.slice);
  }

  /** Where `a` lies relative to `b`. */
  public compare(a: NodeAddress, b: NodeAddress): TargetPlacement {
    if (!this.exists(a) || !this.exists(b)) {
      return 'unknown';
    }
    if (a.step !== b.step) {
      return byIndex(this.stepIndex(a.step), this.stepIndex(b.step));
    }
    if (a.slice === undefined || b.slice === undefined) {
      return nested(a.slice === undefined, b.slice === undefined);
    }
    if (a.slice !== b.slice) {
      const list = this.slices.get(a.step);
      if (list === undefined) {
        return 'unknown';
      }
      return byIndex(list.findIndex(s => s.id === a.slice), list.findIndex(s => s.id === b.slice));
    }
    if (a.subStep === undefined || b.subStep === undefined) {
      return nested(a.subStep === undefined, b.subStep === undefined);
    }
    const stack = this.step(a.step);
    const subs = stack?.kind === 'stack' ? stack.steps.map(sub => sub.id) : [];
    return a.subStep === b.subStep ? 'same' : byIndex(subs.indexOf(a.subStep), subs.indexOf(b.subStep));
  }

  private step(id: string): Step | undefined {
    return this.steps.find(step => step.id === id);
  }

  private stepIndex(id: string): number {
    return this.steps.findIndex(step => step.id === id);
  }
}

/** Decides what each node receives (see the mechanic's tag). */
export class ExtraContextTargeting {
  /** The node order of a pipeline with the slice lists known so far, by stack step id. */
  public order(pipeline: Pick<Pipeline, 'steps'>, slices: ReadonlyMap<string, readonly SliceRef[]> | Readonly<Record<string, readonly SliceRef[]>> = new Map()): NodeOrder {
    const lists = slices instanceof Map ? slices : new Map(Object.entries(slices));
    return new NodeOrder(pipeline.steps, lists as ReadonlyMap<string, readonly SliceRef[]>);
  }

  /** How a target relates to a node: it contains the node (own), runs before it, after it, or matches nothing. */
  public relate(target: ExtraContextTarget, node: NodeAddress, order: NodeOrder): TargetRelation {
    switch (order.compare(target, node)) {
      case 'same':
      case 'contains':
        return 'own';
      case 'before':
        return 'earlier';
      case 'after':
      case 'inside':
        return 'later';
      default:
        return 'unknown';
    }
  }

  /** Where a target lies relative to a point, such as a rerun's `from` or `to`. */
  public place(target: ExtraContextTarget, point: NodeAddress, order: NodeOrder): TargetPlacement {
    return order.compare(target, point);
  }

  /** The entries a node receives: run-wide, then its own, then earlier ones, each group in added order. */
  public select<E extends TargetedEntry>(entries: readonly E[], node: NodeAddress, order: NodeOrder): SelectedEntry<E>[] {
    const groups: Record<SelectedEntry['relation'], SelectedEntry<E>[]> = { 'run-wide': [], own: [], earlier: [] };
    for (const entry of entries) {
      const target = entry.target;
      if (target === undefined) {
        groups['run-wide'].push({ entry, relation: 'run-wide', acrossSlices: false });
        continue;
      }
      const relation = this.relate(target, node, order);
      if (relation !== 'own' && relation !== 'earlier') {
        continue;
      }
      const slice = order.sliceOf(target);
      const acrossSlices = relation === 'earlier' && target.step === node.step && target.slice !== undefined && node.slice !== undefined && target.slice !== node.slice;
      groups[relation].push({ entry, relation, target, acrossSlices, ...slice !== undefined ? { slice } : {} });
    }
    return [...groups['run-wide'], ...groups.own, ...groups.earlier];
  }

  /** The canonical address of a resolved node path. */
  public address(path: NodePath): NodeAddress {
    return { step: path.step, ...path.slice !== undefined ? { slice: path.slice.id } : {}, ...path.subStep !== undefined ? { subStep: path.subStep } : {} };
  }

  /** The canonical address of a node's storage form (`build/02-auth-api/implement`); undefined if it isn't one. */
  public addressOf(storage: string): NodeAddress | undefined {
    const parsed = stepPathCodec.parseStorage(storage);
    return parsed.ok ? this.address(parsed.value) : undefined;
  }

  /** A target in user form, slice by id: `build`, `build:auth-api`, `build:auth-api/implement`. */
  public format(target: ExtraContextTarget): string {
    return stepPathCodec.format({ step: target.step, ...target.slice !== undefined ? { slice: { id: target.slice } } : {}, ...target.subStep !== undefined ? { subStep: target.subStep } : {} }, 'user');
  }
}

function byIndex(a: number, b: number): TargetPlacement {
  if (a < 0 || b < 0) {
    return 'unknown';
  }
  return a === b ? 'same' : a < b ? 'before' : 'after';
}

/** One address stops at a level the other goes below: the shorter one contains the longer. */
function nested(aStops: boolean, bStops: boolean): TargetPlacement {
  if (aStops && bStops) {
    return 'same';
  }
  return aStops ? 'contains' : 'inside';
}

/** The one instance the engine shares. */
export const extraContextTargeting: ExtraContextTargeting = new ExtraContextTargeting();
