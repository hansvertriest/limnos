/**
 * @mechanic run-id
 * @responsibility Own the run id format: name a new run after its scoping doc, say whether a string is a run id and what its parts are, and say which of a run's inputs its scoping doc is and how its name reads.
 * @hides A pure module in the engine (no I/O). Hides which input is the scoping doc (the first required file input in declaration order, else the first file input; none means no slug), that the name comes from the file's original source and not the run's own copy (a rerun's carried value is `inputs/<name>.<ext>`, so its origin is used), the slug rules (base name without extension; Unicode NFKD with combining marks dropped; lowercase; every run of characters outside a-z0-9 becomes one `-`; trimmed of `-`; capped at 32 characters, cut at the last `-` within the cap, or hard at 32 when the first word alone is longer; an empty result means no slug), how a doc's name reads (its base name without extension as the user wrote it, an `upload:<name>` source read as `<name>`), that a recorded run finds its doc again from its own id (the file input whose source slugs to the id's slug; an id without a slug falls back to the first file input), the two formats (`<slug>-<yyyymmdd>-<hhmm>-<3 hex>` and the old `<yyyymmdd>-<hhmm>-<3 hex>`), the parse rule (the last three dash-separated parts are always the date, time and hex; everything before them is the slug, so a slug ending in digits such as `release-2026` stays unambiguous), and the one pattern that accepts both formats and nothing else (lowercase a-z0-9 and single dashes only, so every id is safe as a folder name, a git ref component and a URL segment).
 * @interface scopingSlug(pipeline inputs, bound inputs) → slug | none; formatRunId(slug | none, time, suffix) → id; isRunId(string) → boolean (both formats); parseRunId(id) → { slug | none, date, time, suffix } | none; scopingDocName(run id, recorded inputs) → the doc's name | none.
 * @dependsOn input-spec, pipeline
 * @rejected Deriving the slug inside run-store's createRun: the store does not know the pipeline or which input is the doc, and would grow pipeline knowledge. Deriving it in input-binder: the binder would own naming, and a second copy of the id pattern would still live in the store. Copies of the id regex in the CLI or the UI: each copy drifts the first time the format changes.
 */
import type { Pipeline } from '../pipeline/pipeline.js';

/** The longest slug an id may start with. */
export const MAX_SLUG_LENGTH = 32;

/** Both formats: an optional slug of single-dash-separated words, then `yyyymmdd-hhmm-xxx`. */
const RUN_ID = /^(?:([a-z0-9]+(?:-[a-z0-9]+)*)-)?(\d{8})-(\d{4})-([0-9a-f]{3})$/;

/** A file or text input as bound for a new run: only a file's paths matter here. */
export type SlugInput =
  | { readonly type: 'text' }
  | { readonly type: 'file'; readonly source: string; readonly origin?: string };

export interface RunIdParts {
  /** The scoping doc's slug; absent in the old format. */
  readonly slug?: string;
  /** `yyyymmdd`. */
  readonly date: string;
  /** `hhmm`. */
  readonly time: string;
  /** Three hex characters. */
  readonly suffix: string;
}

/**
 * The slug of the run's scoping doc: the first required file input, else the first file input,
 * named after its original source (never the run's copy under `inputs/`). None when the pipeline
 * has no bound file input or the name leaves nothing.
 */
export function scopingSlug(
  declared: Pipeline['inputs'],
  bound: Readonly<Record<string, SlugInput>>,
): string | undefined {
  const files = Object.values(declared).flatMap(spec => spec.type === 'file' ? [spec] : []);
  const doc = files.find(spec => spec.required) ?? files[0];
  if (doc === undefined) {
    return undefined;
  }
  const input = bound[doc.name];
  if (input?.type !== 'file') {
    return undefined;
  }
  return slugify(input.origin ?? input.source);
}

/** A recorded input value: only a file's original source matters here. */
export type RecordedInput =
  | { readonly type: 'text' }
  | { readonly type: 'file'; readonly source: string };

/**
 * The name of a recorded run's scoping doc as the user wrote it (`Checkout v2`): its base name without
 * the extension. The doc is the file input whose source gave the id its slug; an id without a slug
 * (the old format, or a doc whose name left nothing) takes the first file input. None without one.
 */
export function scopingDocName(id: string, inputs: Readonly<Record<string, RecordedInput>>): string | undefined {
  const sources = Object.values(inputs).flatMap(input => input.type === 'file' ? [input.source] : []);
  const slug = parseRunId(id)?.slug;
  const source = (slug === undefined ? undefined : sources.find(path => slugify(path) === slug)) ?? sources[0];
  if (source === undefined) {
    return undefined;
  }
  const name = baseName(source.startsWith('upload:') ? source.slice('upload:'.length) : source);
  return name === '' ? undefined : name;
}

/** A file path's base name without its extension. */
function baseName(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/** The slug of a file path's base name without its extension, or none when nothing is left. */
export function slugify(path: string): string | undefined {
  const slug = baseName(path)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const capped = cap(slug);
  return capped === '' ? undefined : capped;
}

function cap(slug: string): string {
  if (slug.length <= MAX_SLUG_LENGTH) {
    return slug;
  }
  // A dash at index MAX_SLUG_LENGTH means the first MAX_SLUG_LENGTH characters end on a whole word.
  const cut = slug.lastIndexOf('-', MAX_SLUG_LENGTH);
  return cut > 0 ? slug.slice(0, cut) : slug.slice(0, MAX_SLUG_LENGTH);
}

/** The id of a run started at `time` (local time), named after `slug` when there is one. */
export function formatRunId(slug: string | undefined, time: Date, suffix: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${time.getFullYear()}${pad(time.getMonth() + 1)}${pad(time.getDate())}-${pad(time.getHours())}${pad(time.getMinutes())}`;
  const id = `${slug === undefined ? '' : `${slug}-`}${stamp}-${suffix}`;
  if (!isRunId(id)) {
    throw new Error(`\`${id}\` is not a run id`);
  }
  return id;
}

/** Whether `id` is a run id in either format; anything else is no run (and no path under `runs/`). */
export function isRunId(id: string): boolean {
  return parseRunId(id) !== undefined;
}

/** The parts of a run id: the last three dash-separated parts are the stamp, the rest the slug. */
export function parseRunId(id: string): RunIdParts | undefined {
  const match = RUN_ID.exec(id);
  if (match === null) {
    return undefined;
  }
  const [, slug, date, time, suffix] = match;
  if (date === undefined || time === undefined || suffix === undefined) {
    return undefined;
  }
  if (slug !== undefined && slug.length > MAX_SLUG_LENGTH) {
    return undefined;
  }
  return { ...slug !== undefined ? { slug } : {}, date, time, suffix };
}
