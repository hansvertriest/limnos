/**
 * @mechanic pipeline-schema
 * @responsibility Own the shape of a pipeline YAML as one zod schema that is also the source of the pipeline types.
 * @hides A zod module. Hides key spellings, defaults (kind inferred from foreach, commit auto, onFailure stop, cwd workspace), the discriminated unions for step kinds and context sources, and the rejection of v1-excluded keys (timeout, retries, when, loop, checks, budget), and a git input's `context` (literal project files, no globs, no `..`, no duplicates; on a text or file input rejected as belonging on a git input). Also holds the built-in slice-list schema.
 * @interface Parsed YAML in → typed pipeline draft or schema errors with YAML paths. Slices JSON in → slice list or errors. Types are inferred from the schema, never written by hand.
 * @dependsOn pipeline, step-definition, context-source, output-spec, input-spec, slice, validation-error
 * @rejected Hand-written TypeScript types plus a separate validator: two definitions of the same shape that drift with every new key.
 */
import { z } from 'zod';
import type { DeepReadonly } from '../pipeline/pipeline.js';
import type { Checked } from '../validation/validation-error.js';
import { toValidationErrors } from './issue-mapper.js';
import { oneOf } from './one-of.js';

const KEBAB_CASE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export const kebabCase = (what: string) => z.string().regex(KEBAB_CASE, `${what} must be kebab-case, e.g. \`build-api\``);

const nonEmpty = z.string().min(1, 'must not be empty');

const envSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]).transform(String));
const toolsSchema = z.array(nonEmpty);
const permissionModeSchema = z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan']);
const maxTurnsSchema = z.number().int().positive();

// ---- inputs ----------------------------------------------------------------------------------

const valueInputFields = {
  description: z.string().optional(),
  required: z.boolean().default(false),
  default: z.string().optional(),
};
const fileInputSchema = z.strictObject({ type: z.literal('file'), ...valueInputFields });
const textInputSchema = z.strictObject({ type: z.literal('text'), ...valueInputFields });
/** One repo context file: a literal path in the project, never a glob. */
const repoContextFileSchema = insidePath('must be a file inside the project root (relative, no `..`)')
  .refine(path => !/[*?[\]{}]/.test(path), 'must be a literal file path, not a glob');
const gitInputSchema = z.strictObject({
  type: z.literal('git'),
  description: z.string().optional(),
  base: nonEmpty,
  /** Default path of the repo when the run request gives none. */
  default: z.string().optional(),
  /** The repo's agent conventions: project files every agent node working on this repo gets. */
  context: z.array(repoContextFileSchema).default([]).superRefine((files, ctx) => {
    files.forEach((file, i) => {
      if (files.indexOf(file) !== i) {
        ctx.addIssue({ code: 'custom', path: [i], message: `\`${file}\` is listed twice` });
      }
    });
  }),
});

const inputBodySchema = oneOf<[typeof fileInputSchema, typeof textInputSchema, typeof gitInputSchema]>('an input', raw => {
  switch (raw['type']) {
    case 'file':
    case 'text':
      if ('context' in raw) {
        return { error: '`context` belongs on a git input: it is the repo\'s context for the agents working on it', path: 'context', code: 'unsupported-key' };
      }
      return raw['type'] === 'file' ? fileInputSchema : textInputSchema;
    case 'git':
      return gitInputSchema;
    default:
      return { error: 'type must be file, text or git', path: 'type', code: raw['type'] === undefined ? 'missing-key' : 'invalid-value' };
  }
});

const inputsSchema = z.record(kebabCase('An input name'), inputBodySchema)
  .transform(inputs => Object.fromEntries(Object.entries(inputs).map(([name, spec]) => [name, { name, ...spec }])));

// ---- context sources -------------------------------------------------------------------------

const inputSourceSchema = z.strictObject({ input: kebabCase('An input name') })
  .transform(s => ({ source: 'input' as const, ...s }));
const stepSourceSchema = z.strictObject({ step: kebabCase('A step id'), output: kebabCase('An output name').optional() })
  .transform(s => ({ source: 'step' as const, ...s }));
const fileSourceSchema = z.strictObject({ file: nonEmpty })
  .transform(s => ({ source: 'file' as const, ...s }));
/** A relative path with no `..` segment, so it can't reach outside the folder it is relative to. */
function insidePath(message: string): z.ZodType<string> {
  return nonEmpty.refine(path => !path.startsWith('/') && !/^[a-zA-Z]:/.test(path) && !path.split(/[\\/]/).includes('..'), message);
}

const repoPathSchema = insidePath('must be a glob inside the repo\'s worktree (relative, no `..`)');
const repoSourceSchema = z.strictObject({
  repo: kebabCase('A repo name'),
  paths: z.union([repoPathSchema, z.array(repoPathSchema).min(1)]).transform(p => typeof p === 'string' ? [p] : p),
}).transform(s => ({ source: 'repo' as const, ...s }));
const sliceSourceSchema = z.strictObject({
  slice: z.enum(['current', 'previous']),
  output: kebabCase('An output name').optional(),
}).superRefine((s, ctx) => {
  if (s.slice === 'previous' && s.output === undefined) {
    ctx.addIssue({ code: 'custom', message: '`slice: previous` needs an `output`', path: ['output'], params: { code: 'missing-key' } });
  }
  if (s.slice === 'current' && s.output !== undefined) {
    ctx.addIssue({ code: 'custom', message: '`slice: current` takes no `output`', path: ['output'], params: { code: 'unknown-key' } });
  }
}).transform(s => ({ source: 'slice' as const, ...s }));
const slicesSourceSchema = z.strictObject({ slices: z.literal('all') })
  .transform(s => ({ source: 'slices' as const, ...s }));

const CONTEXT_SOURCES = {
  input: inputSourceSchema,
  step: stepSourceSchema,
  file: fileSourceSchema,
  repo: repoSourceSchema,
  slice: sliceSourceSchema,
  slices: slicesSourceSchema,
} as const;
type ContextSourceKey = keyof typeof CONTEXT_SOURCES;
const CONTEXT_SOURCE_KEYS = Object.keys(CONTEXT_SOURCES) as ContextSourceKey[];

const contextSourceSchema = oneOf<[
  typeof inputSourceSchema, typeof stepSourceSchema, typeof fileSourceSchema,
  typeof repoSourceSchema, typeof sliceSourceSchema, typeof slicesSourceSchema,
]>('a context source', raw => {
  const present = CONTEXT_SOURCE_KEYS.filter(key => key in raw);
  const [only] = present;
  if (only === undefined) {
    return { error: `a context source needs one of ${CONTEXT_SOURCE_KEYS.join(', ')}`, code: 'missing-key' };
  }
  if (present.length > 1) {
    return { error: `a context source has exactly one of ${CONTEXT_SOURCE_KEYS.join(', ')}; found ${present.join(' and ')}`, code: 'invalid-value' };
  }
  return CONTEXT_SOURCES[only];
});

// ---- outputs ---------------------------------------------------------------------------------

const outputFileSchema = insidePath('must be a path inside the step\'s output dir (relative, no `..`)');

const outputSpecSchema = z.strictObject({
  name: kebabCase('An output name'),
  file: outputFileSchema,
  type: z.enum(['md', 'json', 'slices']).optional(),
});

// ---- steps -----------------------------------------------------------------------------------

const commonStepFields = {
  id: kebabCase('A step id'),
  outputs: z.array(outputSpecSchema).default([]),
  git: z.strictObject({ commit: z.enum(['auto', 'none']).default('auto') }).default({ commit: 'auto' }),
  onFailure: z.enum(['stop']).default('stop'),
};

const agentStepSchema = z.strictObject({
  kind: z.literal('agent'),
  ...commonStepFields,
  instructions: nonEmpty.optional(),
  prompt: nonEmpty,
  model: nonEmpty.optional(),
  tools: toolsSchema.optional(),
  permissionMode: permissionModeSchema.optional(),
  maxTurns: maxTurnsSchema.optional(),
  env: envSchema.optional(),
  context: z.array(contextSourceSchema).default([]),
});

const commandStepSchema = z.strictObject({
  kind: z.literal('command'),
  ...commonStepFields,
  run: nonEmpty,
  /** `workspace`, `output` or a repo name. */
  cwd: nonEmpty.default('workspace'),
  env: envSchema.optional(),
});

const commandStepTolerantSchema = commandStepSchema.extend({ context: z.unknown().optional() });

/**
 * Picks agent or command by `kind`. A command step may not have `context[]` (decision q1 = A):
 * that is reported clearly, and the rest of the step is still checked.
 */
function pickRunnableStep(raw: Readonly<Record<string, unknown>>, ctx: z.RefinementCtx) {
  switch (raw['kind']) {
    case 'agent':
      return agentStepSchema;
    case 'command':
      if ('context' in raw) {
        ctx.addIssue({
          code: 'custom',
          path: ['context'],
          message: 'a command step can\'t have `context[]`; reach earlier outputs through templates, e.g. `{{steps.<id>.outputs.<name>}}` (a path)',
          params: { code: 'command-context' },
        });
        // Parse the rest of the step too; the issue above already fails it.
        return commandStepTolerantSchema as unknown as typeof commandStepSchema;
      }
      return commandStepSchema;
    case undefined:
      return { error: 'kind is required: agent or command (a step with `foreach` is a stack and needs no kind)', path: 'kind', code: 'missing-key' };
    default:
      return { error: 'kind must be agent or command', path: 'kind', code: 'invalid-value' };
  }
}

const subStepSchema = oneOf<[typeof agentStepSchema, typeof commandStepSchema]>('a step', (raw, ctx) => {
  if ('foreach' in raw) {
    return { error: 'stacks don\'t nest in v1: a stack\'s sub-steps are agent or command steps', path: 'foreach', code: 'nested-stack' };
  }
  return pickRunnableStep(raw, ctx);
});

const stackStepSchema = z.strictObject({
  id: kebabCase('A step id'),
  foreach: z.strictObject({
    slices: z.strictObject({ step: kebabCase('A step id'), output: kebabCase('An output name') }),
  }),
  steps: z.array(subStepSchema).min(1, 'a stack needs at least one sub-step'),
  onFailure: z.enum(['stop']).default('stop'),
}).transform(s => ({ kind: 'stack' as const, ...s }));

const stepSchema = oneOf<[typeof agentStepSchema, typeof commandStepSchema, typeof stackStepSchema]>('a step', (raw, ctx) => {
  if ('foreach' in raw) {
    if ('kind' in raw) {
      return { error: 'a step with `foreach` is a stack and has no kind', path: 'kind', code: 'invalid-value' };
    }
    return stackStepSchema;
  }
  return pickRunnableStep(raw, ctx);
});

// ---- pipeline --------------------------------------------------------------------------------

const defaultsSchema = z.strictObject({
  model: nonEmpty.optional(),
  tools: toolsSchema.optional(),
  permissionMode: permissionModeSchema.default('acceptEdits'),
  maxTurns: maxTurnsSchema.optional(),
});

export const pipelineDraftSchema = z.strictObject({
  name: kebabCase('A pipeline name'),
  description: z.string().optional(),
  inputs: inputsSchema.default({}),
  defaults: defaultsSchema.default({ permissionMode: 'acceptEdits' }),
  env: envSchema.optional(),
  steps: z.array(stepSchema).min(1, 'a pipeline needs at least one step'),
});

// ---- slice list ------------------------------------------------------------------------------

const sliceSchema = z.strictObject({
  id: kebabCase('A slice id'),
  title: nonEmpty,
  description: z.string(),
  repos: z.array(kebabCase('A repo name')).optional(),
  acceptance: z.array(z.string()).optional(),
  dependsOn: z.array(kebabCase('A slice id')).optional(),
});

export const sliceListSchema = z.strictObject({
  slices: z.array(sliceSchema).min(1, 'a slice list needs at least one slice'),
}).superRefine((list, ctx) => {
  const seen = new Set<string>();
  list.slices.forEach((slice, index) => {
    if (seen.has(slice.id)) {
      ctx.addIssue({ code: 'custom', path: ['slices', index, 'id'], message: `slice id \`${slice.id}\` is used twice`, params: { code: 'duplicate-id' } });
    }
    (slice.dependsOn ?? []).forEach((dependency, d) => {
      if (!seen.has(dependency)) {
        ctx.addIssue({
          code: 'custom',
          path: ['slices', index, 'dependsOn', d],
          message: `\`${dependency}\` is not an earlier slice; dependsOn may only name earlier slices`,
          params: { code: 'unknown-slice' },
        });
      }
    });
    seen.add(slice.id);
  });
});

// ---- types (inferred, never written by hand) --------------------------------------------------

/** A schema-valid pipeline whose references are not checked yet. */
export type PipelineDraft = z.output<typeof pipelineDraftSchema>;

/**
 * @entity input-spec
 * @holds One declared pipeline input: name, type (file, text or git), required, default. A git input is a repo: its name is the repo name and it has a `base` branch, and an optional `context`: an ordered list of files in the project that hold the repo's agent conventions.
 * @invariant Only git inputs have `context`; each entry is a literal file under the project root: no globs, no `..`, no duplicates.
 * @invariant Input names are unique and kebab-case; a git input's name is how the repo is addressed everywhere (context, templates, cwd, refs, events, CLI).
 * @dependsOn pipeline-schema
 */
export type InputSpec = DeepReadonly<PipelineDraft['inputs'][string]>;

/**
 * @entity step-definition
 * @holds One step as written: a discriminated union on kind. Common: id, outputs, `git.commit` (auto or none), `onFailure` (stop). Agent: context sources, instructions file, prompt, model / tools / permissionMode / maxTurns overrides, env. Command: run, cwd (workspace, a repo name or output), env, and no `context[]` (the schema rejects it; a command reaches earlier outputs through templates). Stack: `foreach.slices` ({ step, output }) and its sub-steps.
 * @invariant A stack's sub-steps are agent or command steps; stacks don't nest in v1.
 * @invariant `foreach.slices` points at an earlier output of type slices.
 * @invariant No timeout, retries, when, loops, checks or budgets in v1: the schema rejects them.
 * @dependsOn context-source, output-spec, pipeline-schema
 */
export type StepDefinition = PipelineDraft['steps'][number];

/** @entity step-definition */
export type AgentStep = Extract<StepDefinition, { kind: 'agent' }>;
/** @entity step-definition */
export type CommandStep = Extract<StepDefinition, { kind: 'command' }>;
/** @entity step-definition */
export type StackStep = Extract<StepDefinition, { kind: 'stack' }>;
/** @entity step-definition */
export type SubStepDefinition = StackStep['steps'][number];

/**
 * @entity context-source
 * @holds One entry of a step's `context[]`: `input`, `step` (+ `output`), `file`, `repo` + `paths` (glob or list), and inside a stack `slice: current`, `slice: previous` (+ `output`) and `slices: all`.
 * @invariant `step` sources only point at earlier steps; slice sources only appear inside a stack; `repo` names a declared repo; `file` exists.
 * @invariant Every source is delivered as paths, never inlined.
 * @dependsOn step-definition
 */
export type ContextSource = AgentStep['context'][number];

/**
 * @entity output-spec
 * @holds One declared output: name, file (relative to the step's output dir), type (md, json, slices, or untyped). Every agent step also has an implicit `summary` output (its final message).
 * @invariant Output names are unique per step; `summary` is reserved on agent steps.
 * @invariant Only an agent step can declare type slices.
 * @dependsOn pipeline-schema
 */
export type OutputSpec = z.output<typeof outputSpecSchema>;

/**
 * @entity slice
 * @holds One slice of a slice list (slices.json): id (kebab-case), title, description (md), optional repos, acceptance and dependsOn; plus, at run time, its position (index of total) and its slice key (`02-auth-api`).
 * @invariant Ids are unique in the list; dependsOn names earlier slices only; repos names only repos the run has (omitted = all repos).
 * @invariant Order is list order; a slice list is checked by the built-in slice schema before any stack uses it.
 * @dependsOn pipeline-schema
 */
export type Slice = z.output<typeof sliceSchema>;

/** @entity slice */
export type SliceList = z.output<typeof sliceListSchema>;

/** The implicit output every agent step has: its final message. */
export const SUMMARY_OUTPUT = 'summary';

/** The file in an agent step's output dir that holds its implicit summary output. */
export const SUMMARY_FILE = 'summary.md';

// ---- parsing ---------------------------------------------------------------------------------

/** Parsed YAML in → a typed pipeline draft or schema errors with YAML paths. */
export function parsePipelineDraft(raw: unknown): Checked<PipelineDraft> {
  const result = pipelineDraftSchema.safeParse(raw);
  return result.success ? { ok: true, value: result.data } : { ok: false, errors: toValidationErrors(result.error.issues) };
}

/** Slices JSON in → a slice list or errors. Repo names are checked against the run by the caller. */
export function parseSliceList(raw: unknown): Checked<SliceList> {
  const result = sliceListSchema.safeParse(raw);
  return result.success ? { ok: true, value: result.data } : { ok: false, errors: toValidationErrors(result.error.issues) };
}
