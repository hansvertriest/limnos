/**
 * @mechanic template-engine
 * @responsibility Be the one place that knows the `{{…}}` language and its variable namespace (inputs, steps.<id>.outputs.<name>, slice.*, run.id, repos.<name>.path/baseRef, workspace, outputDir).
 * @hides A service. Hides the parser, which variables exist at which position in a pipeline (slice.* only inside a stack, steps.* only for earlier steps), and how each maps to a value in the execution scope (an output variable is a path).
 * @interface check(text, position in pipeline) → unknown-variable errors (used by validation); render(text, execution-scope) → string; renderCommand(text, execution-scope) → a shell command whose inserted values are shell-quoted.
 * @dependsOn validation-error, execution-scope, repo-binding, step-path
 * @rejected Ad-hoc string replace in each executor plus a separate list of valid names in the validator: validate and run then disagree about what a variable means.
 */
import type { ExecutionScope } from '../execution/execution-scope.js';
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

/** Raised when a template can't be rendered against a scope; validation should have caught it. */
export class TemplateRenderError extends Error {}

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

  /** Every well-formed `{{steps.<id>.outputs.<name>}}` in a text, in text order: the outputs it reads. */
  public outputReferences(text: string): { step: string; output: string }[] {
    return this.parse(text).variables.flatMap(({ expression }) => {
      const [root, id, outputsKey, name, ...extra] = expression.split('.');
      const wellFormed = EXPRESSION.test(expression) && root === 'steps' && outputsKey === 'outputs' && extra.length === 0;
      return wellFormed && id !== undefined && name !== undefined ? [{ step: id, output: name }] : [];
    });
  }

  /**
   * Renders a text against an execution scope. An output variable is a path (a stack's output, a
   * list of paths, is joined with spaces); an optional input that was not given renders empty.
   */
  public render(text: string, scope: ExecutionScope): string {
    return this.renderWith(text, scope, values => values.join(' '));
  }

  /**
   * Renders a command step's `run:`. Every inserted value is shell-quoted, so a path or title with
   * spaces or shell characters stays one word; a list of paths becomes one quoted word per path.
   */
  public renderCommand(text: string, scope: ExecutionScope): string {
    return this.renderWith(text, scope, values => values.map(shellQuote).join(' '));
  }

  private renderWith(text: string, scope: ExecutionScope, join: (values: readonly string[]) => string): string {
    const { variables, syntaxErrors } = this.parse(text);
    if (syntaxErrors.length > 0) {
      throw new TemplateRenderError(syntaxErrors.join('; '));
    }
    let out = '';
    let cursor = 0;
    for (const variable of variables) {
      const close = text.indexOf('}}', variable.offset) + 2;
      const value = this.valueOf(variable.expression, scope);
      out += text.slice(cursor, variable.offset) + join(typeof value === 'string' ? [value] : value);
      cursor = close;
    }
    return out + text.slice(cursor);
  }

  /** A variable's value: a string, or a list of paths for a stack's output. */
  private valueOf(expression: string, scope: ExecutionScope): string | readonly string[] {
    const [root, a, b, c] = expression.split('.');
    const missing = (why: string) => new TemplateRenderError(`\`{{${expression}}}\`: ${why}`);
    switch (root) {
      case 'inputs': {
        const input = scope.inputs[a ?? ''];
        return input === undefined ? '' : input.type === 'file' ? input.path : input.value;
      }
      case 'steps': {
        const value = scope.outputs[a ?? '']?.[c ?? ''];
        if (b !== 'outputs' || value === undefined) {
          throw missing('no such output has been produced');
        }
        return value;
      }
      case 'slice': {
        if (scope.slice === undefined) {
          throw missing('not inside a stack');
        }
        const { slice, position, branch } = scope.slice;
        const fields: Record<string, string> = {
          id: slice.id, title: slice.title, index: String(position.index), branch, repos: (slice.repos ?? Object.keys(scope.repos)).join(', '),
        };
        const field = fields[a ?? ''];
        if (field === undefined) {
          throw missing('unknown slice field');
        }
        return field;
      }
      case 'repos': {
        const repo = scope.repos[a ?? ''];
        if (repo === undefined || (b !== 'path' && b !== 'baseRef')) {
          throw missing('unknown repo or field');
        }
        // The base commit, not the branch name: it stays what the run started from.
        return b === 'path' ? repo.worktree : repo.baseSha;
      }
      case 'run':
        return scope.runId;
      case 'workspace':
        return scope.workspace;
      case 'outputDir':
        return scope.outputDir;
      default:
        throw missing('unknown variable');
    }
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

const SHELL_SAFE = /^[A-Za-z0-9_/.,:=@%+-]+$/;

/** POSIX single-quoting; plain words (paths without spaces, ids) are left as they are. */
export function shellQuote(value: string): string {
  if (SHELL_SAFE.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function oneField(rest: readonly string[], fields: readonly string[], owner: string): string | undefined {
  const [field, ...extra] = rest;
  if (field !== undefined && extra.length === 0 && fields.includes(field)) {
    return undefined;
  }
  return `\`${owner}\` has the fields ${fields.join(', ')}`;
}
