/**
 * @mechanic fingerprinter
 * @responsibility Compute a node's fingerprint and compare two fingerprints.
 * @hides A service. Hides canonical serialisation of a step definition, which files and inputs count, that the run's own id inside run files doesn't count (a slice's branch name in `slice.json`), that the bundle's entries are split into components by their origin, never by their label: declared ones are `context`, the repo context of the node's repos is `repoContext` (repo name, path and contents; empty for a node that got none), the extra context entries are `extraContext` (empty for a node that got none), that a patched node's basis (the parent node's fingerprint and its commit range per repo) is the component `basis` while its previous outputs don't count as context, and the hash.
 * @interface fingerprint({ step, invocation, inputs, runId, runDir, basis? }) → fingerprint; diff(a, b) → changed components.
 * @dependsOn fingerprint, step-definition, step-invocation, template-engine, run, pipeline, refs
 * @rejected Comparing raw YAML text: whitespace edits warn, and context file edits are missed.
 * @rejected Counting repo context under `context`: the warning could then not say that the repo conventions changed.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { ContextEntry, ContextOrigin, StepInvocation } from '../execution/step-invocation.js';
import type { DeepReadonly } from '../pipeline/pipeline.js';
import type { CommitRange } from '../run/refs.js';
import type { InputValue } from '../run/run.js';
import type { AgentStep, CommandStep } from '../schema/pipeline-schema.js';
import type { TemplateEngine } from '../template/template-engine.js';
import { FINGERPRINT_COMPONENTS } from './fingerprint.js';
import type { Fingerprint, FingerprintComponent } from './fingerprint.js';

/** What a node's fingerprint is computed from. */
export interface FingerprintRequest {
  readonly step: DeepReadonly<AgentStep | CommandStep>;
  /** The resolved invocation: effective settings, the instructions path and the context bundle. */
  readonly invocation: StepInvocation;
  /** Every input value of the run; only the ones the step reads count. */
  readonly inputs: Readonly<Record<string, InputValue>>;
  /** The run's id; inside files of the run folder it doesn't count, so two runs compare equal. */
  readonly runId: string;
  /** The run folder; paths inside it count relative to it. */
  readonly runDir: string;
  /** A patched node: the parent node's fingerprint hash and its own commit range per repo. */
  readonly basis?: FingerprintBasis;
}

/** What a patched node patched. */
export interface FingerprintBasis {
  readonly fingerprint?: string;
  readonly commits: Readonly<Record<string, CommitRange>>;
}

const INPUT_VARIABLE = /^inputs\.([A-Za-z0-9_-]+)$/;

/** What a component missing from an older fingerprint stands for: no extra context or repo context, no basis. */
const ABSENT: Partial<Record<FingerprintComponent, string>> = { repoContext: sha256(canonical([])), extraContext: sha256(canonical([])), basis: sha256(canonical(null)) };

export class Fingerprinter {
  constructor(private readonly templates: Pick<TemplateEngine, 'parse'>) {}

  public async fingerprint(request: FingerprintRequest): Promise<Fingerprint> {
    const { step, invocation, runDir } = request;
    const digest = (path: string) => fileDigest(path, isInside(path, runDir) ? request.runId : undefined);
    const entries = (bundle: readonly ContextEntry[]) => Promise.all(bundle.map(async entry => ({
      label: entry.label,
      path: portable(entry.path, runDir),
      content: await digest(entry.path),
    })));
    const of = (origin: ContextOrigin) => invocation.context.filter(entry => entry.origin === origin);
    const parts: Record<FingerprintComponent, unknown> = {
      definition: step,
      settings: settingsOf(invocation, runDir),
      instructions: invocation.kind === 'agent' && invocation.instructionsPath !== undefined
        ? await digest(invocation.instructionsPath)
        : null,
      context: await entries(of('declared')),
      repoContext: await entries(of('repo-context')),
      inputs: await this.inputsRead(request, digest),
      extraContext: await entries(of('extra-context')),
      basis: request.basis ?? null,
    };
    const components = Object.fromEntries(FINGERPRINT_COMPONENTS.map(name => [name, sha256(canonical(parts[name]))])) as Record<FingerprintComponent, string>;
    return { hash: sha256(FINGERPRINT_COMPONENTS.map(name => `${name}:${components[name]}`).join('\n')), components };
  }

  /** The components that differ; every component when there's nothing to compare with. */
  public diff(a: Fingerprint | undefined, b: Fingerprint | undefined): FingerprintComponent[] {
    if (a === undefined || b === undefined) {
      return [...FINGERPRINT_COMPONENTS];
    }
    return FINGERPRINT_COMPONENTS.filter(name => (a.components[name] ?? ABSENT[name]) !== (b.components[name] ?? ABSENT[name]));
  }

  /** Inputs named by an `input:` context source or an `{{inputs.x}}` template, by name. */
  private async inputsRead({ step, inputs }: FingerprintRequest, digest: (path: string) => Promise<string>): Promise<Record<string, unknown>> {
    const names = new Set<string>();
    const text = step.kind === 'agent' ? step.prompt : step.run;
    for (const variable of this.templates.parse(text).variables) {
      const match = INPUT_VARIABLE.exec(variable.expression);
      if (match?.[1] !== undefined) {
        names.add(match[1]);
      }
    }
    if (step.kind === 'agent') {
      for (const source of step.context) {
        if (source.source === 'input') {
          names.add(source.input);
        }
      }
    }
    const read: Record<string, unknown> = {};
    for (const name of [...names].sort()) {
      const value = inputs[name];
      read[name] = value === undefined ? null : value.type === 'text' ? { text: value.value } : { file: await digest(value.path) };
    }
    return read;
  }
}

/** The settings the step ends up with, defaults and pipeline env applied. */
function settingsOf(invocation: StepInvocation, runDir: string): unknown {
  const common = { env: invocation.env, cwd: portable(invocation.cwd, runDir) };
  if (invocation.kind === 'command') {
    return common;
  }
  return { ...common, model: invocation.model ?? null, tools: invocation.tools ?? null, permissionMode: invocation.permissionMode, maxTurns: invocation.maxTurns ?? null };
}

/** A path inside the run folder as a run-relative POSIX path; others stay as they are. */
function portable(path: string, runDir: string): string {
  return isInside(path, runDir) ? relative(runDir, path).split(sep).join('/') : path;
}

function isInside(path: string, dir: string): boolean {
  const inside = relative(dir, path);
  return inside !== '' && !inside.startsWith('..') && !isAbsolute(inside);
}

/** The content hash of a file, with `runId` (when given) masked out, or a marker when it can't be read. */
async function fileDigest(path: string, runId?: string): Promise<string> {
  try {
    const content = await readFile(path);
    return sha256(runId === undefined ? content : content.toString('utf8').split(runId).join('<run>'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EISDIR' ? 'directory' : 'missing';
  }
}

/** JSON with sorted keys, so key order in the YAML doesn't change the hash. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      return Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
    }
    return inner;
  }) ?? 'null';
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
