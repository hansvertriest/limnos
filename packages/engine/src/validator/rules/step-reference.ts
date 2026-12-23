import type { ValidationError } from '../../validation/validation-error.js';
import type { OutlineEntry, PipelineOutline } from '../pipeline-outline.js';

/** Why `id` can't be referenced from `entry` (only earlier steps can), or undefined when it can. */
export function checkStepReference(outline: PipelineOutline, entry: OutlineEntry, id: string, path: string): ValidationError | undefined {
  if (entry.visible.has(id)) {
    return undefined;
  }
  const target = outline.byId.get(id);
  if (target === undefined) {
    return { code: 'unknown-step', path, message: `no step named \`${id}\`` };
  }
  if (target === entry) {
    return { code: 'forward-reference', path, message: `step \`${id}\` can't refer to itself` };
  }
  if (target.step === entry.stack) {
    return { code: 'forward-reference', path, message: `\`${id}\` is the stack this step is in; refer to an earlier sub-step or a step before the stack` };
  }
  if (target.order > entry.order) {
    return { code: 'forward-reference', path, message: `\`${id}\` comes later; a step can only refer to earlier steps` };
  }
  const stackId = target.stack?.id ?? '';
  return { code: 'unknown-step', path, message: `\`${id}\` is a sub-step of stack \`${stackId}\`; refer to \`${stackId}\` instead` };
}
