import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** The built-in tools the buddy may use, all read-only. */
export const CODE_TOOLS = ['Read', 'Grep', 'Glob'] as const;

export type ReadDecision = { readonly allow: true } | { readonly allow: false; readonly reason: string };

/**
 * Decide whether one built-in tool call stays inside the checkout, or inside one of the extra
 * read-only roots (folders or single files: the run's pipeline snapshot, its input copies, its
 * nodes' output folders). Paths are resolved against the checkout and through symlinks, so a link
 * in the PR that points outside them is refused too. Anything that is not one of the code tools is
 * refused.
 */
export async function checkReadInside(root: string, toolName: string, input: unknown, extraRoots: readonly string[] = []): Promise<ReadDecision> {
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
  const roots = [await realpath(root), ...await Promise.all(extraRoots.map(extra => realOf(resolve(extra))))];
  for (const path of paths) {
    const real = await realOf(resolve(root, path));
    if (!roots.some(allowed => inside(allowed, real))) {
      return {
        allow: false,
        reason: extraRoots.length > 0
          ? `${path} is outside the PR checkout and the run's pipeline, inputs and outputs; only those can be read`
          : `${path} is outside the PR checkout; only files of this PR can be read`,
      };
    }
  }
  return { allow: true };
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !rel.startsWith('..') && !isAbsolute(rel);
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
