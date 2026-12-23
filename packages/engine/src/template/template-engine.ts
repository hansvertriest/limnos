/**
 * @mechanic template-engine
 * @responsibility Be the one place that knows the `{{…}}` language and its variable namespace (inputs, steps.<id>.outputs.<name>, slice.*, run.id, repos.<name>.path/baseRef, workspace, outputDir).
 * @hides A service. Hides the parser, which variables exist at which position in a pipeline (slice.* only inside a stack, steps.* only for earlier steps), and how each maps to a value in the execution scope (an output variable is a path).
 * @interface check(text, position in pipeline) → unknown-variable errors (used by validation); render(text, execution-scope) → string.
 * @dependsOn validation-error
 * @rejected Ad-hoc string replace in each executor plus a separate list of valid names in the validator: validate and run then disagree about what a variable means.
 */
import type { ValidationError } from '../validation/validation-error.js';

/** What a template can see at one position in a pipeline. */
export interface TemplatePosition {
  /** Declared inputs of type file or text. */
  readonly inputs: ReadonlySet<string>;
  /** Declared repos (inputs of type git). */
  readonly repos: ReadonlySet<string>;
  /** Steps that finished before this position, with the names of their outputs. */
  readonly steps: ReadonlyMap<string, ReadonlySet<string>>;
  readonly inStack: boolean;
}

/** One `{{…}}` occurrence in a text. */
export interface TemplateVariable {
  readonly expression: string;
  readonly offset: number;
}

const SLICE_FIELDS = ['id', 'title', 'index', 'branch', 'repos'] as const;
const REPO_FIELDS = ['path', 'baseRef'] as const;
const EXPRESSION = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

export class TemplateEngine {
  /** Every `{{…}}` in a text, plus syntax errors for unbalanced braces. */
  public parse(text: string): { variables: TemplateVariable[]; syntaxErrors: string[] } {
    const variables: TemplateVariable[] = [];
    const syntaxErrors: string[] = [];
    let cursor = 0;
    for (;;) {
      const open = text.indexOf('{{', cursor);
      const strayClose = text.indexOf('}}', cursor);
      if (strayClose !== -1 && (open === -1 || strayClose < open)) {
        syntaxErrors.push(`\`}}\` at offset ${strayClose} has no matching \`{{\``);
      }
      if (open === -1) {
        return { variables, syntaxErrors };
      }
      const close = text.indexOf('}}', open + 2);
      if (close === -1) {
        syntaxErrors.push(`\`{{\` at offset ${open} is never closed`);
        return { variables, syntaxErrors };
      }
      variables.push({ expression: text.slice(open + 2, close).trim(), offset: open });
      cursor = close + 2;
    }
  }

  /** Unknown-variable and syntax errors for a text at a position; `path` is the YAML path of the text. */
  public check(text: string, position: TemplatePosition, path: string): ValidationError[] {
    const { variables, syntaxErrors } = this.parse(text);
    const errors: ValidationError[] = syntaxErrors.map(message => ({ code: 'template-syntax', message, path }));
    for (const variable of variables) {
      const problem = this.problemWith(variable.expression, position);
      if (problem !== undefined) {
        errors.push({ code: 'unknown-template-variable', message: `\`{{${variable.expression}}}\`: ${problem}`, path });
      }
    }
    return errors;
  }

  /** Why an expression doesn't resolve at a position, or undefined when it does. */
  private problemWith(expression: string, position: TemplatePosition): string | undefined {
    if (!EXPRESSION.test(expression)) {
      return 'not a variable name';
    }
    const [root, ...rest] = expression.split('.');
    switch (root) {
      case 'inputs':
        return this.checkInput(rest, position);
      case 'steps':
        return this.checkStep(rest, position);
      case 'slice':
        if (!position.inStack) {
          return '`slice.*` is only available inside a stack';
        }
        return oneField(rest, SLICE_FIELDS, 'slice');
      case 'repos':
        return this.checkRepo(rest, position);
      case 'run':
        return rest.length === 1 && rest[0] === 'id' ? undefined : 'the only run variable is `run.id`';
      case 'workspace':
      case 'outputDir':
        return rest.length === 0 ? undefined : `\`${root}\` has no fields`;
      default:
        return 'unknown variable; use inputs.*, steps.<id>.outputs.<name>, slice.*, run.id, repos.<name>.path|baseRef, workspace or outputDir';
    }
  }

  private checkInput(rest: readonly string[], position: TemplatePosition): string | undefined {
    const [name, ...extra] = rest;
    if (name === undefined || extra.length > 0) {
      return 'write `inputs.<name>`';
    }
    if (position.repos.has(name)) {
      return `\`${name}\` is a repo; use \`repos.${name}.path\` or \`repos.${name}.baseRef\``;
    }
    return position.inputs.has(name) ? undefined : `no input named \`${name}\``;
  }

  private checkStep(rest: readonly string[], position: TemplatePosition): string | undefined {
    const [id, outputsKey, name, ...extra] = rest;
    if (id === undefined || outputsKey !== 'outputs' || name === undefined || extra.length > 0) {
      return 'write `steps.<id>.outputs.<name>`';
    }
    const outputs = position.steps.get(id);
    if (outputs === undefined) {
      return `\`${id}\` is not an earlier step`;
    }
    return outputs.has(name) ? undefined : `step \`${id}\` has no output \`${name}\``;
  }

  private checkRepo(rest: readonly string[], position: TemplatePosition): string | undefined {
    const [name, ...fields] = rest;
    if (name === undefined) {
      return 'write `repos.<name>.path` or `repos.<name>.baseRef`';
    }
    if (!position.repos.has(name)) {
      return `no repo named \`${name}\``;
    }
    return oneField(fields, REPO_FIELDS, `repos.${name}`);
  }
}

function oneField(rest: readonly string[], fields: readonly string[], owner: string): string | undefined {
  const [field, ...extra] = rest;
  if (field !== undefined && extra.length === 0 && fields.includes(field)) {
    return undefined;
  }
  return `\`${owner}\` has the fields ${fields.join(', ')}`;
}
