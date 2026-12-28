/**
 * @entity validation-error
 * @holds One problem found while loading a pipeline or a request: code, message, the YAML path (e.g. `steps[2].context[0].step`) and file; for a problem in a YAML file, its 1-based line and column.
 * @invariant Loading returns all errors it finds, not only the first.
 */
export interface ValidationError {
  readonly code: ValidationErrorCode;
  readonly message: string;
  /** The YAML path of the offending value, e.g. `steps[2].context[0].step`; empty for the whole document. */
  readonly path: string;
  readonly file?: string;
  /** 1-based source position of the value, when the YAML source is known. */
  readonly line?: number;
  readonly column?: number;
}

/** @entity validation-error */
export type ValidationErrorCode =
  | 'file-not-found'
  | 'file-outside-project'
  | 'yaml-syntax'
  | 'missing-key'
  | 'unknown-key'
  | 'unsupported-key'
  | 'invalid-value'
  | 'no-repo'
  | 'duplicate-id'
  | 'duplicate-output'
  | 'reserved-output'
  | 'slices-output-not-agent'
  | 'unknown-step'
  | 'forward-reference'
  | 'unknown-output'
  | 'unknown-input'
  | 'unknown-repo'
  | 'slice-outside-stack'
  | 'invalid-foreach'
  | 'command-context'
  | 'nested-stack'
  | 'unknown-template-variable'
  | 'template-syntax'
  | 'invalid-step-path'
  | 'unknown-slice'
  | 'missing-input'
  | 'run-setup-failed'
  | 'missing-repo'
  | 'not-a-repo'
  | 'unknown-ref'
  | 'unknown-run'
  | 'invalid-run-state'
  | 'changed-step'
  | 'parent-not-reached'
  | 'repo-mismatch';

/** One segment of a YAML path: a mapping key or a sequence index. */
export type PathSegment = string | number;

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Formats `['steps', 2, 'context', 0, 'step']` as `steps[2].context[0].step`. */
export function formatYamlPath(segments: readonly PathSegment[]): string {
  let out = '';
  for (const segment of segments) {
    if (typeof segment === 'number') {
      out += `[${segment}]`;
    } else if (PLAIN_KEY.test(segment)) {
      out += out === '' ? segment : `.${segment}`;
    } else {
      out += `[${JSON.stringify(segment)}]`;
    }
  }
  return out;
}

/** The inverse of {@link formatYamlPath}. */
export function parseYamlPath(path: string): PathSegment[] {
  const segments: PathSegment[] = [];
  const pattern = /([A-Za-z_][A-Za-z0-9_-]*)|\[(\d+)\]|\[("(?:[^"\\]|\\.)*")\]/g;
  for (const match of path.matchAll(pattern)) {
    if (match[1] !== undefined) {
      segments.push(match[1]);
    } else if (match[2] !== undefined) {
      segments.push(Number(match[2]));
    } else if (match[3] !== undefined) {
      segments.push(JSON.parse(match[3]) as string);
    }
  }
  return segments;
}

/** The outcome of parsing or checking something that can fail with validation errors. */
export type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };
