import type { GitReader } from './git-repo.js';

/** Packages that mark a project dyffle can analyse. */
const SUPPORTED_PACKAGES = ['@nestjs/core', '@nestjs/common', 'vue', 'nuxt'];

export type Support = { readonly supported: true } | { readonly supported: false; readonly reason: string };

/**
 * Whether dyffle can check a repo at a commit: it indexes NestJS and Vue projects, recognised by
 * their dependencies in the root `package.json`. Anything else gets a plain diff.
 */
export class ProjectSupport {
  public async at(git: GitReader, commit: string): Promise<Support> {
    const text = await git.show(commit, 'package.json');
    if (text === undefined) {
      return { supported: false, reason: 'dyffle supports NestJS and Vue projects; this repo has no package.json at its root' };
    }
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { supported: false, reason: 'the root package.json is not valid JSON' };
    }
    const names = ['dependencies', 'devDependencies', 'peerDependencies'].flatMap(field => {
      const value = manifest[field];
      return typeof value === 'object' && value !== null ? Object.keys(value) : [];
    });
    return SUPPORTED_PACKAGES.some(name => names.includes(name))
      ? { supported: true }
      : { supported: false, reason: 'dyffle supports NestJS and Vue projects; this repo depends on neither' };
  }
}
