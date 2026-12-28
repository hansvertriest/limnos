/**
 * @mechanic output-readers
 * @responsibility Say which later steps of a pipeline read each output: by a `step` or `slice: previous` context source, or by a `{{steps.<id>.outputs.<name>}}` template variable.
 * @hides A pure query over a loaded pipeline, built on the validator's pipeline outline and template-engine's variable parsing. Hides walking stacks and their sub-steps, the slice sources (`slice: previous` reads the same sub-step's output of the slice before), the implicit `summary` output, and template variables in prompts, commands, cwd and env.
 * @interface readersOf(pipeline) → per output (step id, sub-step id?, output name) the reading steps in run order, each with how it reads it (context or template).
 * @dependsOn pipeline, template-engine, pipeline-validator, context-source, step-path
 * @rejected The UI finding readers in the snapshot's YAML itself: the `{{…}}` language would get a second owner outside template-engine, and a reference the validator accepts could be missed.
 */
import type { PipelineDraft, StackStep, StepDefinition, SubStepDefinition } from '../schema/pipeline-schema.js';
import type { TemplateEngine } from '../template/template-engine.js';
import { PipelineOutline } from '../validator/pipeline-outline.js';
import type { OutlineEntry } from '../validator/pipeline-outline.js';
import type { Pipeline } from './pipeline.js';

/** One step of a pipeline as written: a top-level step id, or a stack id and one of its sub-steps. */
export interface PipelineStepRef {
  readonly step: string;
  readonly subStep?: string;
}

/**
 * How a step reads an output: through a context source (`step`, `slice: previous`, `slices: all`),
 * a `{{steps.<id>.outputs.<name>}}` variable in its prompt or command, or as a stack's
 * `foreach.slices` list.
 */
export type ReadKind = 'context' | 'template' | 'foreach';

/** One step that reads an output, and how. */
export interface OutputReader extends PipelineStepRef {
  readonly how: ReadKind;
}

/** One output of a pipeline (declared, or an agent's implicit `summary`) and the steps that read it, in run order. */
export interface OutputReaders {
  readonly output: PipelineStepRef & { readonly name: string };
  readonly readers: readonly OutputReader[];
}

/** Finds the readers of every output of a pipeline (a pure query; never throws for a valid pipeline). */
export class OutputReaderIndex {
  constructor(private readonly templates: TemplateEngine) {}

  public readersOf(pipeline: Pipeline): OutputReaders[] {
    // A loaded pipeline is a deep-readonly draft; the outline only reads it.
    const outline = new PipelineOutline(pipeline as unknown as PipelineDraft);
    const byKey = new Map<string, { output: OutputReaders['output']; readers: OutputReader[] }>();
    for (const entry of outline.entries) {
      if (entry.step.kind === 'stack') {
        continue;
      }
      const ref = refOf(entry);
      for (const name of PipelineOutline.outputsOf(entry.step)) {
        byKey.set(keyOf(ref, name), { output: { ...ref, name }, readers: [] });
      }
    }
    for (const entry of outline.entries) {
      const reader = refOf(entry);
      for (const read of this.readsOf(outline, entry)) {
        const target = byKey.get(keyOf(read.target, read.name));
        const already = target?.readers.some(r => r.step === reader.step && r.subStep === reader.subStep && r.how === read.how) ?? true;
        if (!already) {
          target?.readers.push({ ...reader, how: read.how });
        }
      }
    }
    return [...byKey.values()];
  }

  /** The outputs one step reads, each as the step that wrote it and the output's name. */
  private readsOf(outline: PipelineOutline, entry: OutlineEntry): { target: PipelineStepRef; name: string; how: ReadKind }[] {
    const step = entry.step;
    if (step.kind === 'stack') {
      const { step: id, output } = step.foreach.slices;
      return this.targets(outline, entry, id, output).map(target => ({ ...target, how: 'foreach' }));
    }
    const reads: { target: PipelineStepRef; name: string; how: ReadKind }[] = [];
    const text = step.kind === 'agent' ? step.prompt : step.run;
    for (const reference of this.templates.outputReferences(text)) {
      reads.push(...this.targets(outline, entry, reference.step, reference.output).map(t => ({ ...t, how: 'template' as const })));
    }
    if (step.kind === 'agent') {
      for (const source of step.context) {
        if (source.source === 'step') {
          reads.push(...this.targets(outline, entry, source.step, source.output).map(t => ({ ...t, how: 'context' as const })));
        } else if (source.source === 'slice' && source.slice === 'previous' && source.output !== undefined) {
          reads.push({ target: refOf(entry), name: source.output, how: 'context' });
        } else if (source.source === 'slices' && entry.stack !== undefined) {
          const { step: id, output } = entry.stack.foreach.slices;
          reads.push(...this.targets(outline, entry, id, output).map(t => ({ ...t, how: 'context' as const })));
        }
      }
    }
    return reads;
  }

  /**
   * The outputs a reference `id` (+ `output`, or every output when absent) names from `entry`: an
   * earlier sub-step of the same stack, a top-level step, or a stack (its sub-steps' outputs).
   */
  private targets(outline: PipelineOutline, entry: OutlineEntry, id: string, output: string | undefined): { target: PipelineStepRef; name: string }[] {
    const sibling = entry.stack?.steps.find(sub => sub.id === id);
    if (sibling !== undefined && sibling.id !== entry.step.id) {
      return namesOf(sibling, output).map(name => ({ target: { step: entry.stack?.id ?? '', subStep: sibling.id }, name }));
    }
    const target = outline.byId.get(id);
    if (target === undefined || target.stack !== undefined) {
      return [];
    }
    if (target.step.kind === 'stack') {
      const stack: StackStep = target.step;
      return stack.steps.flatMap(sub => namesOf(sub, output).map(name => ({ target: { step: stack.id, subStep: sub.id }, name })));
    }
    return namesOf(target.step, output).map(name => ({ target: { step: id }, name }));
  }
}

function namesOf(step: StepDefinition | SubStepDefinition, output: string | undefined): string[] {
  const names = [...PipelineOutline.outputsOf(step)];
  return output === undefined ? names : names.filter(name => name === output);
}

function refOf(entry: OutlineEntry): PipelineStepRef {
  return entry.stack === undefined ? { step: entry.step.id } : { step: entry.stack.id, subStep: entry.step.id };
}

function keyOf(ref: PipelineStepRef, name: string): string {
  return `${ref.step}/${ref.subStep ?? ''}/${name}`;
}
