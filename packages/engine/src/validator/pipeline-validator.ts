/**
 * @mechanic pipeline-validator
 * @responsibility Check the references in a schema-valid pipeline draft and collect every problem as a validation error.
 * @hides A composite of small check rules (Composite/Chain): unique ids, `step:` refs only backwards, slice sources and `foreach` targets, repo names in context, cwd and templates, files exist (instructions, `file:` context and a git input's repo context at `inputs.<name>.context[<i>]`), outputs of type slices only on agent steps, template variables (through template-engine). New checks are new rules.
 * @interface Pipeline draft + project root → validation errors (empty = valid).
 * @dependsOn pipeline-schema, template-engine, validation-error, step-definition
 * @rejected One long validate function in the loader: every new key touches it, and single rules can't be tested alone.
 */
import type { PipelineDraft } from '../schema/pipeline-schema.js';
import type { ValidationError } from '../validation/validation-error.js';
import { PipelineOutline } from './pipeline-outline.js';

/** What every rule gets to look at. */
export interface RuleContext {
  readonly outline: PipelineOutline;
  readonly projectRoot: string;
}

/** One reference check. A rule only reports; it never stops the others. */
export interface ValidationRule {
  check(context: RuleContext): ValidationError[] | Promise<ValidationError[]>;
}

/** Checks a draft's references; the loader depends on this, not on the composite. */
export interface PipelineChecker {
  validate(draft: PipelineDraft, projectRoot: string): Promise<ValidationError[]>;
}

/** Runs every rule and collects all their errors, in rule order (Composite). */
export class PipelineValidator implements PipelineChecker {
  constructor(private readonly rules: readonly ValidationRule[]) {}

  public async validate(draft: PipelineDraft, projectRoot: string): Promise<ValidationError[]> {
    const context: RuleContext = { outline: new PipelineOutline(draft), projectRoot };
    const results = await Promise.all(this.rules.map(async rule => rule.check(context)));
    return results.flat();
  }
}
