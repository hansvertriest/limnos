/**
 * @mechanic pipeline-loader
 * @responsibility Turn a pipeline file into a valid pipeline or a list of validation errors.
 * @hides A service. Hides YAML parsing (with source positions for error paths), path resolution against the project root, the order schema → reference checks, and collecting the list of referenced files the snapshot needs (instructions, `file:` context and the git inputs' repo context). Loads from a run's snapshot folder the same way.
 * @interface Path (or a snapshot folder) → pipeline | validation-error[].
 * @dependsOn pipeline-schema, pipeline-validator, pipeline, validation-error, engine-config
 * @rejected Letting the runner parse YAML lazily as it reaches each step: errors show up halfway through a paid run.
 */
import { resolve } from 'node:path';
import { LineCounter, parseDocument } from 'yaml';
import type { Document } from 'yaml';
import type { FileSystem } from '../config/engine-config.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import { parsePipelineDraft } from '../schema/pipeline-schema.js';
import type { PipelineDraft } from '../schema/pipeline-schema.js';
import type { PipelineChecker } from '../validator/pipeline-validator.js';
import { parseYamlPath } from '../validation/validation-error.js';
import type { Checked, ValidationError } from '../validation/validation-error.js';

export class PipelineLoader {
  constructor(
    private readonly fileSystem: FileSystem,
    private readonly checker: PipelineChecker,
    private readonly projectRoot: string,
  ) {}

  /**
   * Loads a pipeline file. `path` and every path in the pipeline resolve against `root`: the
   * project root by default, or a run's snapshot folder.
   */
  public async load(path: string, root: string = this.projectRoot): Promise<Checked<Pipeline>> {
    const file = resolve(root, path);
    if (!await this.fileSystem.exists(file)) {
      return failed([{ code: 'file-not-found', path: '', file, message: `pipeline file \`${path}\` does not exist` }]);
    }
    const lineCounter = new LineCounter();
    const document = parseDocument(await this.fileSystem.readText(file), { lineCounter, prettyErrors: true });
    if (document.errors.length > 0) {
      return failed(document.errors.map(e => {
        const position = e.linePos?.[0];
        return { code: 'yaml-syntax', path: '', file, message: (e.message.split('\n')[0] ?? e.message).replace(/ at line \d+, column \d+:?$/, ''), ...position ? { line: position.line, column: position.col } : {} };
      }));
    }
    const locate = (error: ValidationError): ValidationError => ({ ...error, file, ...position(document, lineCounter, error.path) });

    const draft = parsePipelineDraft(document.toJS());
    if (!draft.ok) {
      return failed(draft.errors.map(locate));
    }
    const errors = await this.checker.validate(draft.value, root);
    if (errors.length > 0) {
      return failed(errors.map(locate));
    }
    return { ok: true, value: deepFreeze({ ...draft.value, sourceFile: file, referencedFiles: referencedFiles(draft.value) }) };
  }
}

function failed(errors: ValidationError[]): Checked<Pipeline> {
  return { ok: false, errors };
}

/** Line and column of the value at a YAML path, or of its closest ancestor that exists. */
function position(document: Document, lineCounter: LineCounter, path: string): { line?: number; column?: number } {
  const segments = parseYamlPath(path);
  for (let length = segments.length; length > 0; length--) {
    const node: unknown = document.getIn(segments.slice(0, length), true);
    const range = (node as { range?: [number, number, number] } | undefined)?.range;
    if (range !== undefined) {
      const { line, col } = lineCounter.linePos(range[0]);
      return { line, column: col };
    }
  }
  return {};
}

function referencedFiles(draft: PipelineDraft): string[] {
  const files = new Set<string>();
  for (const input of Object.values(draft.inputs)) {
    if (input.type === 'git') {
      input.context.forEach(file => files.add(file));
    }
  }
  const steps = draft.steps.flatMap(step => step.kind === 'stack' ? step.steps : [step]);
  for (const step of steps) {
    if (step.kind !== 'agent') {
      continue;
    }
    if (step.instructions !== undefined) {
      files.add(step.instructions);
    }
    for (const source of step.context) {
      if (source.source === 'file') {
        files.add(source.file);
      }
    }
  }
  return [...files];
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}
