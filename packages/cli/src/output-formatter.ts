/**
 * @mechanic output-formatter
 * @responsibility Render the engine's returned data for the terminal or as JSON.
 * @hides Strategy: a text formatter and a JSON formatter (`--json`). Hides tables, the step/slice tree, durations and cost formatting, and validation errors with their YAML paths.
 * @interface format(validation-errors | run summaries | run + step-runs | refs | output) → string.
 * @dependsOn engine-api, pipeline, validation-error
 * @rejected Formatting inside each command: list and show would format runs differently and --json would be re-implemented five times.
 */
import { relative } from 'node:path';
import type { LoadResult, Pipeline, ValidationError } from '@limnos/engine';

/** Renders engine data as a string; one strategy per output mode. */
export interface OutputFormatter {
  /** The result of validating the pipeline at `path` (as the user typed it). */
  validation(path: string, result: LoadResult): string;
}

/** Human-readable output for a terminal. */
export class TextFormatter implements OutputFormatter {
  constructor(private readonly cwd: string) {}

  public validation(path: string, result: LoadResult): string {
    if (result.ok) {
      return `OK  ${path}  ${this.describe(result.pipeline)}`;
    }
    const count = result.errors.length;
    const lines = [`FAILED  ${path}  ${count} error${count === 1 ? '' : 's'}`];
    for (const error of result.errors) {
      lines.push(`  ${this.where(error)}  ${error.code}`, `      ${error.message}`);
    }
    return lines.join('\n');
  }

  private describe(pipeline: Pipeline): string {
    const steps = pipeline.steps.reduce((n, step) => n + (step.kind === 'stack' ? 1 + step.steps.length : 1), 0);
    const repos = Object.values(pipeline.inputs).filter(input => input.type === 'git').map(input => input.name);
    return `(${pipeline.name}: ${steps} steps, repos ${repos.join(', ')})`;
  }

  private where(error: ValidationError): string {
    const file = error.file !== undefined ? relative(this.cwd, error.file) : '';
    const position = error.line !== undefined ? `:${error.line}:${error.column ?? 1}` : '';
    const location = file !== '' ? `${file}${position}` : '';
    return [location, error.path].filter(part => part !== '').join('  ') || '(pipeline)';
  }
}

/** The engine's data as JSON, unchanged (`--json`). */
export class JsonFormatter implements OutputFormatter {
  public validation(_path: string, result: LoadResult): string {
    return JSON.stringify(result, null, 2);
  }
}
