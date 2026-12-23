import { resolve } from 'node:path';
import type { FileSystem } from '../../config/engine-config.js';
import type { ValidationError } from '../../validation/validation-error.js';
import type { RuleContext, ValidationRule } from '../pipeline-validator.js';

/** Instructions files and `file:` context sources exist under the project root. */
export class FilesExistRule implements ValidationRule {
  constructor(private readonly fileSystem: FileSystem) {}

  public async check({ outline, projectRoot }: RuleContext): Promise<ValidationError[]> {
    const references: { file: string; path: string }[] = [];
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
    const found = await Promise.all(references.map(r => this.fileSystem.exists(resolve(projectRoot, r.file))));
    return references
      .filter((_, i) => found[i] !== true)
      .map(r => ({ code: 'file-not-found' as const, path: r.path, message: `file \`${r.file}\` does not exist (paths resolve against the project root)` }));
  }
}
