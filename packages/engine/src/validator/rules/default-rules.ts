import type { FileSystem } from '../../config/engine-config.js';
import type { TemplateEngine } from '../../template/template-engine.js';
import type { ValidationRule } from '../pipeline-validator.js';
import { FilesExistRule } from './files-exist-rule.js';
import { ContextReferenceRule, CwdRule, ForeachRule } from './reference-rules.js';
import { OutputNamesRule, RepoDeclaredRule, UniqueIdsRule } from './structure-rules.js';
import { TemplateRule } from './template-rule.js';

/** The v1 rule set, in the order their errors are reported. */
export function defaultRules(fileSystem: FileSystem, templates: TemplateEngine): ValidationRule[] {
  return [
    new RepoDeclaredRule(),
    new UniqueIdsRule(),
    new OutputNamesRule(),
    new ContextReferenceRule(),
    new ForeachRule(),
    new CwdRule(),
    new FilesExistRule(fileSystem),
    new TemplateRule(templates),
  ];
}
