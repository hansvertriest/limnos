/**
 * @mechanic input-binder
 * @responsibility Match a run request's input values, repo paths and base overrides against the pipeline's declared inputs and produce the run's inputs and repo bindings; and say which branches a repo path offers as a base.
 * @hides A service. Hides required/default handling, unknown-name errors, text vs file inputs (a file must exist; run-store copies it into the run), resolving repo paths to their top-level folder, rejecting one repository bound twice (also through a linked worktree), choosing each git input's base (the request's override for that repo name, trimmed, an empty one counting as none, else the pipeline's `base`), rejecting an override whose name is not a git input of the pipeline (the same unknown-name error as an unknown repo path, on field `bases.<name>`), resolving the chosen base to its commit SHA through git-client (any ref git resolves: local branch, remote-tracking branch, tag or SHA; failure is `unknown-ref` on field `bases.<name>` for an override, its message naming the ref and the repo, and on the input's field for the pipeline's base, as today), recording the base exactly as given (not normalised) with that SHA; and, for the base picker, the same path rule (top-level folder, `not a git repository` as the same error the binder gives for a bad repo path) followed by the repo's branch list.
 * @interface Pipeline + run request (inputs, repo paths, bases by repo name) → bound input values + repo sources (each with its base and base SHA), or validation errors before anything is created. branches(repo path) → repo-branches | validation-error[].
 * @dependsOn pipeline, run-request, repo-binding, git-client, validation-error, engine-config, run-store, repo-branches
 * @rejected Validating inputs inside the CLI: every client would re-implement it, and the UI would accept runs the CLI rejects. Resolving the override in each client (CLI, UI): the base rule and the unknown-ref check would live twice and drift. A separate branch-listing service next to the binder: it would copy the binder's rule for what a repo path means and its not-a-repo error, so the picker could accept a path that starting the run then refuses.
 */
import { resolve } from 'node:path';
import type { FileSystem } from '../config/engine-config.js';
import type { GitClientFactory } from '../git/git-client.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { RepoSource } from '../run/repo-binding.js';
import type { RepoBranches } from './repo-branches.js';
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

  public async bind(pipeline: Pipeline, request: Pick<RunRequest, 'inputs' | 'repos' | 'bases'>): Promise<Checked<BoundRequest>> {
    const errors: ValidationError[] = [];
    const given = request.inputs ?? {};
    const givenRepos = request.repos ?? {};
    const givenBases = request.bases ?? {};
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

    for (const name of Object.keys(givenBases)) {
      const spec = pipeline.inputs[name];
      if (spec?.type !== 'git') {
        errors.push(error('unknown-repo', `bases.${name}`, spec === undefined ? `the pipeline has no repo \`${name}\`` : `\`${name}\` is a ${spec.type} input, not a repo`));
      }
    }

    const inputs: Record<string, BoundInput> = {};
    const repos: RepoSource[] = [];
    const commonDirs: string[] = [];
    for (const spec of declared) {
      if (spec.type === 'git') {
        const override = givenBases[spec.name]?.trim();
        const base = override !== undefined && override !== '' ? { ref: override, overridden: true } : { ref: spec.base, overridden: false };
        const repo = await this.bindRepo(spec.name, base, givenRepos[spec.name] ?? spec.default, errors);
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

  /**
   * The branches the repository at `path` offers as a base (resolved against the project root, to
   * its top-level folder), or the binder's not-a-repo error on field `path`.
   */
  public async branches(path: string): Promise<Checked<RepoBranches>> {
    const topLevel = await this.topLevel(path);
    if (topLevel === undefined) {
      return { ok: false, errors: [error('not-a-repo', 'path', `\`${path}\` is not a git repository`)] };
    }
    const client = this.git(topLevel);
    const [list, current] = await Promise.all([client.listBranches(), client.currentBranch()]);
    return { ok: true, value: { path: topLevel, ...current !== undefined ? { current } : {}, local: list.local, remote: list.remote } };
  }

  private async topLevel(path: string): Promise<string | undefined> {
    const absolute = resolve(this.projectRoot, path);
    return await this.fileSystem.exists(absolute) ? this.git(absolute).topLevel() : undefined;
  }

  private async bindRepo(name: string, base: ChosenBase, path: string | undefined, errors: ValidationError[]): Promise<{ source: RepoSource; commonDir: string } | undefined> {
    const at = `repos.${name}`;
    if (path === undefined) {
      errors.push(error('missing-repo', at, `repo \`${name}\` needs a path (\`--repo ${name}=<path>\`)`));
      return undefined;
    }
    const topLevel = await this.topLevel(path);
    if (topLevel === undefined) {
      errors.push(error('not-a-repo', at, `repo \`${name}\`: \`${path}\` is not a git repository`));
      return undefined;
    }
    const baseSha = await this.git(topLevel).resolveCommit(base.ref);
    if (baseSha === undefined) {
      errors.push(base.overridden
        ? error('unknown-ref', `bases.${name}`, `repo \`${name}\`: base \`${base.ref}\` does not resolve to a commit in ${topLevel}`)
        : error('unknown-ref', at, `repo \`${name}\`: base branch \`${base.ref}\` does not exist in ${topLevel}`));
      return undefined;
    }
    return { source: { name, path: topLevel, base: base.ref, baseSha }, commonDir: await this.git(topLevel).commonDir() };
  }
}

/** The base a git input starts from: the request's override, else the pipeline's `base`. */
interface ChosenBase {
  readonly ref: string;
  readonly overridden: boolean;
}

function error(code: ValidationError['code'], path: string, message: string): ValidationError {
  return { code, path, message };
}
