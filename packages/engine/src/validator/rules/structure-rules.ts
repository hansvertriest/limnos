import { posix } from 'node:path';
import { SUMMARY_FILE, SUMMARY_OUTPUT } from '../../schema/pipeline-schema.js';
import type { ValidationError } from '../../validation/validation-error.js';
import type { RuleContext, ValidationRule } from '../pipeline-validator.js';

/** A pipeline declares at least one repo (an input of type git). */
export class RepoDeclaredRule implements ValidationRule {
  public check({ outline }: RuleContext): ValidationError[] {
    if (outline.repos.size > 0) {
      return [];
    }
    return [{ code: 'no-repo', path: 'inputs', message: 'a pipeline declares at least one repo: an input with `type: git`' }];
  }
}

/** Step ids are unique across the whole pipeline, sub-steps of a stack included. */
export class UniqueIdsRule implements ValidationRule {
  public check({ outline }: RuleContext): ValidationError[] {
    return outline.entries.flatMap(entry => {
      const first = outline.byId.get(entry.step.id);
      if (first === undefined || first === entry) {
        return [];
      }
      return [{ code: 'duplicate-id' as const, path: `${entry.path}.id`, message: `step id \`${entry.step.id}\` is already used at ${first.path}` }];
    });
  }
}

/**
 * Output names are unique per step, the `summary` name and its file `summary.md` are reserved on
 * agent steps, and only agent steps output slices.
 */
export class OutputNamesRule implements ValidationRule {
  public check({ outline }: RuleContext): ValidationError[] {
    const errors: ValidationError[] = [];
    for (const entry of outline.entries) {
      const step = entry.step;
      if (step.kind === 'stack') {
        continue;
      }
      const seen = new Set<string>();
      step.outputs.forEach((output, k) => {
        const path = `${entry.path}.outputs[${k}]`;
        if (seen.has(output.name)) {
          errors.push({ code: 'duplicate-output', path: `${path}.name`, message: `output \`${output.name}\` is declared twice in step \`${step.id}\`` });
        }
        seen.add(output.name);
        if (step.kind === 'agent' && output.name === SUMMARY_OUTPUT) {
          errors.push({ code: 'reserved-output', path: `${path}.name`, message: `\`${SUMMARY_OUTPUT}\` is reserved: every agent step has it (its final message)` });
        }
        if (step.kind === 'agent' && posix.normalize(output.file.replaceAll('\\', '/')) === SUMMARY_FILE) {
          errors.push({ code: 'reserved-output', path: `${path}.file`, message: `\`${SUMMARY_FILE}\` is reserved: the implicit \`${SUMMARY_OUTPUT}\` output is written there` });
        }
        if (step.kind === 'command' && output.type === 'slices') {
          errors.push({ code: 'slices-output-not-agent', path: `${path}.type`, message: 'only an agent step can declare an output of type slices' });
        }
      });
    }
    return errors;
  }
}
