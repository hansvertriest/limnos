import type { ContextSource } from '../../schema/pipeline-schema.js';
import type { ValidationError } from '../../validation/validation-error.js';
import { PipelineOutline } from '../pipeline-outline.js';
import type { OutlineEntry } from '../pipeline-outline.js';
import type { RuleContext, ValidationRule } from '../pipeline-validator.js';
import { checkStepReference } from './step-reference.js';

/** Context sources name declared inputs and repos, earlier steps and their outputs; slice sources only appear in a stack. */
export class ContextReferenceRule implements ValidationRule {
  public check({ outline }: RuleContext): ValidationError[] {
    return outline.entries.flatMap(entry => {
      if (entry.step.kind !== 'agent') {
        return [];
      }
      return entry.step.context.flatMap((source, k) => this.checkSource(outline, entry, source, `${entry.path}.context[${k}]`));
    });
  }

  private checkSource(outline: PipelineOutline, entry: OutlineEntry, source: ContextSource, path: string): ValidationError[] {
    switch (source.source) {
      case 'input':
        if (outline.repos.has(source.input)) {
          return [{ code: 'unknown-input', path: `${path}.input`, message: `\`${source.input}\` is a repo; use \`{ repo: ${source.input}, paths: … }\`` }];
        }
        return outline.valueInputs.has(source.input) ? [] : [{ code: 'unknown-input', path: `${path}.input`, message: `no input named \`${source.input}\`` }];
      case 'step':
        return this.checkStepSource(outline, entry, source.step, source.output, path);
      case 'repo':
        return outline.repos.has(source.repo) ? [] : [{ code: 'unknown-repo', path: `${path}.repo`, message: `no repo named \`${source.repo}\`` }];
      case 'slice':
      case 'slices': {
        if (entry.stack === undefined) {
          return [{ code: 'slice-outside-stack', path: `${path}.${source.source}`, message: `\`${source.source}\` sources are only available inside a stack` }];
        }
        if (source.source === 'slice' && source.output !== undefined && !PipelineOutline.outputsOf(entry.step).has(source.output)) {
          return [{ code: 'unknown-output', path: `${path}.output`, message: `\`slice: previous\` reads this step's own output from earlier slices, and step \`${entry.step.id}\` has no output \`${source.output}\`` }];
        }
        return [];
      }
      case 'file':
        return [];
    }
  }

  private checkStepSource(outline: PipelineOutline, entry: OutlineEntry, id: string, output: string | undefined, path: string): ValidationError[] {
    const problem = checkStepReference(outline, entry, id, `${path}.step`);
    if (problem !== undefined) {
      return [problem];
    }
    if (output !== undefined && !(entry.visible.get(id)?.has(output) ?? false)) {
      return [{ code: 'unknown-output', path: `${path}.output`, message: `step \`${id}\` has no output \`${output}\`` }];
    }
    return [];
  }
}

/** `foreach.slices` points at an earlier output of type slices. */
export class ForeachRule implements ValidationRule {
  public check({ outline }: RuleContext): ValidationError[] {
    return outline.entries.flatMap(entry => {
      if (entry.step.kind !== 'stack') {
        return [];
      }
      const { step: id, output } = entry.step.foreach.slices;
      const path = `${entry.path}.foreach.slices`;
      const problem = checkStepReference(outline, entry, id, `${path}.step`);
      if (problem !== undefined) {
        return [problem];
      }
      const target = outline.byId.get(id)?.step;
      const spec = target !== undefined && target.kind !== 'stack' ? target.outputs.find(o => o.name === output) : undefined;
      if (spec === undefined) {
        return [{ code: 'unknown-output' as const, path: `${path}.output`, message: `step \`${id}\` declares no output \`${output}\`` }];
      }
      if (spec.type !== 'slices') {
        return [{ code: 'invalid-foreach' as const, path: `${path}.output`, message: `output \`${id}.${output}\` must have \`type: slices\` to drive a stack` }];
      }
      return [];
    });
  }
}

/** A command step's `cwd` is `workspace`, `output` or a declared repo. */
export class CwdRule implements ValidationRule {
  public check({ outline }: RuleContext): ValidationError[] {
    return outline.entries.flatMap(entry => {
      const step = entry.step;
      if (step.kind !== 'command' || step.cwd === 'workspace' || step.cwd === 'output' || outline.repos.has(step.cwd)) {
        return [];
      }
      return [{ code: 'unknown-repo' as const, path: `${entry.path}.cwd`, message: `cwd must be workspace, output or a repo name; no repo named \`${step.cwd}\`` }];
    });
  }
}
