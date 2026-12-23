/** @mechanic pipeline-schema */
import { z } from 'zod';

export type RawMapping = Readonly<Record<string, unknown>>;

/** A choice made by a {@link oneOf} picker: the schema to parse with, or an error message. */
export type Pick<S extends z.ZodType> = S | { readonly error: string; readonly code?: string; readonly path?: string };

export function isMapping(value: unknown): value is RawMapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A union whose branch is chosen by looking at the raw mapping (by `kind`, by which source key is
 * present, …). Unlike `z.union` it reports the errors of the one branch that applies, so the user
 * reads "`run` is required" instead of a list of every branch that didn't match.
 */
export function oneOf<const S extends readonly z.ZodType[]>(
  what: string,
  pick: (raw: RawMapping, ctx: z.RefinementCtx) => Pick<S[number]>,
): z.ZodType<z.output<S[number]>, unknown> {
  return z.unknown().transform((raw, ctx): z.output<S[number]> => {
    if (!isMapping(raw)) {
      ctx.addIssue({ code: 'custom', message: `${what} must be a mapping` });
      return z.NEVER;
    }
    const choice = pick(raw, ctx);
    if ('error' in choice) {
      ctx.addIssue({
        code: 'custom',
        message: choice.error,
        ...choice.path !== undefined ? { path: [choice.path] } : {},
        ...choice.code !== undefined ? { params: { code: choice.code } } : {},
      });
      return z.NEVER;
    }
    const parsed = choice.safeParse(raw);
    if (parsed.success) {
      return parsed.data;
    }
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ ...issue });
    }
    return z.NEVER;
  });
}
