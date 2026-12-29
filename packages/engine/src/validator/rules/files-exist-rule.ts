import { isAbsolute, resolve } from 'node:path';
import type { FileSystem } from '../../config/engine-config.js';
import type { ValidationError } from '../../validation/validation-error.js';
import type { RuleContext, ValidationRule } from '../pipeline-validator.js';

/** Instructions files, `file:` context sources and git inputs' repo context are relative paths inside the project root, and exist. */
export class FilesExistRule implements ValidationRule {
  constructor(private readonly fileSystem: FileSystem) {}

  public async check({ outline, projectRoot }: RuleContext): Promise<ValidationError[]> {
    const references: { file: string; path: string }[] = [];
    for (const input of Object.values(outline.draft.inputs)) {
      if (input.type === 'git') {
        input.context.forEach((file, i) => references.push({ file, path: `inputs.${input.name}.context[${i}]` }));
      }
    }
    for (const entry of outline.entries) {
      if (entry.step.kind !== 'agent') {
        continue;
      }
      if (entry.step.instructions !== undefined) {
        references.push({ file: entry.step.instructions, path: `${entry.path}.instructions` });
      }
      entry.step.context.forEach((source, k) => {
        if (source.source === 'file') {
          references.push({ file: source.file, path: `${entry.path}.context[${k}].file` });
        }
      });
    }
    const outside = references.filter(r => isOutside(r.file));
    const inside = references.filter(r => !isOutside(r.file));
    const found = await Promise.all(inside.map(r => this.fileSystem.exists(resolve(projectRoot, r.file))));
    return [
      ...outside.map(r => ({ code: 'file-outside-project' as const, path: r.path, message: `file \`${r.file}\` must be a relative path inside the project root (no absolute path, no \`..\`)` })),
      ...inside
        .filter((_, i) => found[i] !== true)
        .map(r => ({ code: 'file-not-found' as const, path: r.path, message: `file \`${r.file}\` does not exist (paths resolve against the project root)` })),
    ];
  }
}

/** An absolute path, or one with a `..` segment, could leave the project root. */
function isOutside(file: string): boolean {
  return isAbsolute(file) || file.split(/[\\/]/).includes('..');
}
