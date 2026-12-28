import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** The built-in tools the buddy may use, all read-only. */
export const CODE_TOOLS = ['Read', 'Grep', 'Glob'] as const;

export type ReadDecision = { readonly allow: true } | { readonly allow: false; readonly reason: string };

/**
 * Decide whether one built-in tool call stays inside the checkout. Paths are resolved against the checkout
 * and through symlinks, so a link in the PR that points outside it is refused too. Anything that is not
 * one of the code tools is refused.
 */
export async function checkReadInside(root: string, toolName: string, input: unknown): Promise<ReadDecision> {
  if (!(CODE_TOOLS as readonly string[]).includes(toolName)) {
    return { allow: false, reason: `${toolName} is not available to the Review Buddy` };
  }
  const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const paths: string[] = [];
  if (toolName === 'Read') {
    if (typeof args['file_path'] !== 'string') {
      return { allow: false, reason: 'Read needs a file_path' };
    }
    paths.push(args['file_path']);
  } else if (typeof args['path'] === 'string' && args['path'] !== '') {
    paths.push(args['path']);
  }
  // A glob is a path too: Glob's `pattern` and Grep's `glob` filter (Grep's `pattern` is a regex).
  const globs = toolName === 'Glob' ? [args['pattern']] : toolName === 'Grep' ? [args['glob']] : [];
  for (const pattern of globs) {
    if (typeof pattern === 'string' && escapes(pattern)) {
      return { allow: false, reason: `the pattern ${pattern} reaches outside the PR checkout` };
    }
  }
  const realRoot = await realpath(root);
  for (const path of paths) {
    const real = await realOf(resolve(root, path));
    const rel = relative(realRoot, real);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      return { allow: false, reason: `${path} is outside the PR checkout; only files of this PR can be read` };
    }
  }
  return { allow: true };
}

function escapes(pattern: string): boolean {
  return isAbsolute(pattern) || pattern.startsWith('~') || pattern.split(/[\\/]/).includes('..');
}

/** The real path of `path`, or of its nearest existing ancestor joined with the rest. */
async function realOf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await realOf(parent), basename(path));
  }
}
