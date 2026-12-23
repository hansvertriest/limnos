/** @mechanic pipeline-schema */
import type { z } from 'zod';
import { formatYamlPath } from '../validation/validation-error.js';
import type { PathSegment, ValidationError, ValidationErrorCode } from '../validation/validation-error.js';

/** Keys that are planned for a later version: v1 rejects them with a clear reason. */
const LATER_KEYS: ReadonlySet<string> = new Set([
  'retries', 'when', 'loop', 'checks', 'budget', 'mcpServers', 'extends', 'include', 'parallel', 'schema',
]);

/** Keys that were dropped from the spec. */
const OUT_KEYS: ReadonlySet<string> = new Set(['timeout']);

type Issue = z.core.$ZodIssue;

/** Turns zod issues into validation errors with YAML paths and messages a pipeline author can act on. */
export function toValidationErrors(issues: readonly Issue[]): ValidationError[] {
  return issues.flatMap(issue => mapIssue(issue));
}

function mapIssue(issue: Issue): ValidationError[] {
  const segments = issue.path.filter((s): s is PathSegment => typeof s !== 'symbol');
  switch (issue.code) {
    case 'unrecognized_keys':
      return issue.keys.map(key => unknownKey(segments, key));
    case 'invalid_type':
      if (issue.message.endsWith('received undefined')) {
        return [error('missing-key', segments, `\`${describeKey(segments)}\` is required`)];
      }
      return [error('invalid-value', segments, `must be ${article(issue.expected)}`)];
    case 'invalid_value':
      return [error('invalid-value', segments, `must be ${issue.values.map(v => String(v)).join(' or ')}`)];
    case 'invalid_key':
      return [error('invalid-value', segments, issue.issues.map(i => i.message).join('; '))];
    case 'custom':
      return [error(customCode(issue), segments, issue.message)];
    default:
      return [error('invalid-value', segments, issue.message)];
  }
}

function unknownKey(parent: readonly PathSegment[], key: string): ValidationError {
  const path = [...parent, key];
  if (OUT_KEYS.has(key)) {
    return error('unsupported-key', path, `\`${key}\` is not part of the v1 spec`);
  }
  if (LATER_KEYS.has(key)) {
    return error('unsupported-key', path, `\`${key}\` is not supported in v1 (planned for a later version)`);
  }
  return error('unknown-key', path, `unknown key \`${key}\``);
}

function customCode(issue: z.core.$ZodIssueCustom): ValidationErrorCode {
  const code: unknown = (issue.params as Record<string, unknown> | undefined)?.['code'];
  return typeof code === 'string' ? code as ValidationErrorCode : 'invalid-value';
}

function describeKey(segments: readonly PathSegment[]): string {
  const last = segments.at(-1);
  return last === undefined ? 'value' : String(last);
}

function article(type: string): string {
  return /^[aeiou]/.test(type) ? `an ${type}` : `a ${type}`;
}

function error(code: ValidationErrorCode, segments: readonly PathSegment[], message: string): ValidationError {
  return { code, message, path: formatYamlPath(segments) };
}
