/**
 * @mechanic input-binder
 * @responsibility Match a run request's input values and repo paths against the pipeline's declared inputs and produce the run's inputs and repo bindings.
 * @hides A service. Hides required/default handling, unknown-name errors, text vs file inputs (a file must exist; run-store copies it into the run), resolving repo paths to their top-level folder, rejecting one repository bound twice (also through a linked worktree) and looking up each repo's base commit SHA (through git-client).
 * @interface Pipeline + run request → bound input values + repo sources, or validation errors before anything is created.
 * @dependsOn pipeline, run-request, repo-binding, git-client, validation-error, engine-config, run-store
 * @rejected Validating inputs inside the CLI: every client would re-implement it, and the UI would accept runs the CLI rejects.
 */
import { resolve } from 'node:path';
import type { FileSystem } from '../config/engine-config.js';
import type { GitClientFactory } from '../git/git-client.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { RepoSource } from '../run/repo-binding.js';
import type { RunRequest } from '../run/run-request.js';
import type { BoundInput } from '../store/run-store.js';
import type { Checked, ValidationError } from '../validation/validation-error.js';

export interface BoundRequest {
  readonly inputs: Readonly<Record<string, BoundInput>>;
  readonly repos: readonly RepoSource[];
}

export class InputBinder {
  constructor(
    private readonly fileSystem: FileSystem,
    private readonly git: GitClientFactory,
    private readonly projectRoot: string,
  ) {}

  public async bind(pipeline: Pipeline, request: Pick<RunRequest, 'inputs' | 'repos'>): Promise<Checked<BoundRequest>> {
    const errors: ValidationError[] = [];
    const given = request.inputs ?? {};
    const givenRepos = request.repos ?? {};
    const declared = Object.values(pipeline.inputs);

    for (const name of Object.keys(given)) {
      const spec = pipeline.inputs[name];
      if (spec === undefined) {
        errors.push(error('unknown-input', `inputs.${name}`, `the pipeline has no input \`${name}\``));
      } else if (spec.type === 'git') {
        errors.push(error('unknown-input', `inputs.${name}`, `\`${name}\` is a repo; pass it as a repo path (\`--repo ${name}=<path>\`)`));
      }
    }
    for (const name of Object.keys(givenRepos)) {
      const spec = pipeline.inputs[name];
      if (spec?.type !== 'git') {
        errors.push(error('unknown-repo', `repos.${name}`, spec === undefined ? `the pipeline has no repo \`${name}\`` : `\`${name}\` is a ${spec.type} input, not a repo`));
      }
    }

    const inputs: Record<string, BoundInput> = {};
    const repos: RepoSource[] = [];
    const commonDirs: string[] = [];
    for (const spec of declared) {
      if (spec.type === 'git') {
        const repo = await this.bindRepo(spec.name, spec.base, givenRepos[spec.name] ?? spec.default, errors);
        if (repo !== undefined) {
          repos.push(repo.source);
          commonDirs.push(repo.commonDir);
        }
        continue;
      }
      const value = given[spec.name] ?? spec.default;
      if (value === undefined) {
        if (spec.required) {
          errors.push(error('missing-input', `inputs.${spec.name}`, `input \`${spec.name}\` is required`));
        }
        continue;
      }
      if (spec.type === 'text') {
        inputs[spec.name] = { type: 'text', value };
        continue;
      }
      const source = resolve(this.projectRoot, value);
      if (!await this.fileSystem.exists(source)) {
        errors.push(error('file-not-found', `inputs.${spec.name}`, `input \`${spec.name}\`: file \`${value}\` does not exist`));
        continue;
      }
      inputs[spec.name] = { type: 'file', source };
    }

    // Compared by the shared git dir, so a repo and one of its linked worktrees count as one.
    const seen = new Map<string, string>();
    repos.forEach((repo, k) => {
      const commonDir = commonDirs[k] ?? repo.path;
      const other = seen.get(commonDir);
      if (other !== undefined) {
        errors.push(error('invalid-value', `repos.${repo.name}`, `repos \`${other}\` and \`${repo.name}\` are the same repository (${commonDir})`));
      }
      seen.set(commonDir, repo.name);
    });
    return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { inputs, repos } };
  }

  private async bindRepo(name: string, base: string, path: string | undefined, errors: ValidationError[]): Promise<{ source: RepoSource; commonDir: string } | undefined> {
    const at = `repos.${name}`;
    if (path === undefined) {
      errors.push(error('missing-repo', at, `repo \`${name}\` needs a path (\`--repo ${name}=<path>\`)`));
      return undefined;
    }
    const absolute = resolve(this.projectRoot, path);
    const topLevel = await this.fileSystem.exists(absolute) ? await this.git(absolute).topLevel() : undefined;
    if (topLevel === undefined) {
      errors.push(error('not-a-repo', at, `repo \`${name}\`: \`${path}\` is not a git repository`));
      return undefined;
    }
    const baseSha = await this.git(topLevel).resolveCommit(base);
    if (baseSha === undefined) {
      errors.push(error('unknown-ref', at, `repo \`${name}\`: base branch \`${base}\` does not exist in ${topLevel}`));
      return undefined;
    }
    return { source: { name, path: topLevel, base, baseSha }, commonDir: await this.git(topLevel).commonDir() };
  }
}

function error(code: ValidationError['code'], path: string, message: string): ValidationError {
  return { code, path, message };
}
