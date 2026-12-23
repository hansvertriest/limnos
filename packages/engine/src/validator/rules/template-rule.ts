import type { TemplateEngine } from '../../template/template-engine.js';
import type { ValidationError } from '../../validation/validation-error.js';
import type { RuleContext, ValidationRule } from '../pipeline-validator.js';

/** Every variable in a prompt or command resolves at that step's position (through template-engine). */
export class TemplateRule implements ValidationRule {
  constructor(private readonly templates: TemplateEngine) {}

  public check({ outline }: RuleContext): ValidationError[] {
    return outline.entries.flatMap(entry => {
      const position = outline.templatePosition(entry);
      switch (entry.step.kind) {
        case 'agent':
          return this.templates.check(entry.step.prompt, position, `${entry.path}.prompt`);
        case 'command':
          return this.templates.check(entry.step.run, position, `${entry.path}.run`);
        case 'stack':
          return [];
      }
    });
  }
}
