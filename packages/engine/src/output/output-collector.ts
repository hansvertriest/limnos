/**
 * @mechanic output-collector
 * @responsibility Decide whether a finished step produced what it declared, and record its outputs.
 * @hides A service with a validator per output type (Strategy: md, json, slices, untyped). Hides existence checks, JSON parsing, slice-list validation (built-in schema + repo names exist), and writing the agent's final message as the `summary` output. Later per-output schemas are one more validator.
 * @interface Step definition + node + step-result + repo names → output paths by name, or a failure with reasons.
 * @dependsOn output-spec, pipeline-schema, step-result, run-store, step-definition, validation-error, pipeline
 * @rejected Validating slices where the stack reads them: a bad slice list would fail at the stack, not at the slicer that produced it.
 */
import { parseSliceList, SUMMARY_FILE, SUMMARY_OUTPUT } from '../schema/pipeline-schema.js';
import type { AgentStep, CommandStep, OutputSpec } from '../schema/pipeline-schema.js';
import type { StepResult } from '../execution/step-result.js';
import type { DeepReadonly } from '../pipeline/pipeline.js';
import type { RunStore } from '../store/run-store.js';

/** The part of run-store the collector uses. */
export type OutputStore = Pick<RunStore, 'readOutputFile' | 'writeOutputFile' | 'outputPath'>;

export interface CollectRequest {
  readonly runId: string;
  /** The node's storage path. */
  readonly node: string;
  readonly step: DeepReadonly<AgentStep | CommandStep>;
  readonly result: StepResult;
  readonly repoNames: readonly string[];
}

export type Collected =
  | { readonly ok: true; readonly outputs: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Checks one type of output's contents (Strategy); returns problems, empty when it is fine. */
export interface OutputValidator {
  validate(content: string, context: { readonly repoNames: readonly string[] }): string[];
}

export class OutputCollector {
  private readonly validators: Readonly<Record<NonNullable<OutputSpec['type']> | 'untyped', OutputValidator>> = {
    untyped: { validate: () => [] },
    md: { validate: () => [] },
    json: new JsonValidator(),
    slices: new SlicesValidator(),
  };

  constructor(private readonly store: OutputStore) {}

  public async collect(request: CollectRequest): Promise<Collected> {
    const { runId, node, step, result, repoNames } = request;
    const outputs: Record<string, string> = {};
    const errors: string[] = [];
    for (const spec of step.outputs) {
      const content = await this.store.readOutputFile(runId, node, spec.file);
      if (content === undefined) {
        errors.push(`output \`${spec.name}\`: \`${spec.file}\` was not produced`);
        continue;
      }
      const problems = this.validators[spec.type ?? 'untyped'].validate(content, { repoNames });
      errors.push(...problems.map(problem => `output \`${spec.name}\` (${spec.file}): ${problem}`));
      outputs[spec.name] = this.store.outputPath(runId, node, spec.file);
    }
    if (step.kind === 'agent' && outputs[SUMMARY_OUTPUT] === undefined) {
      outputs[SUMMARY_OUTPUT] = await this.store.writeOutputFile(runId, node, SUMMARY_FILE, result.finalMessage ?? '');
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, outputs };
  }
}

class JsonValidator implements OutputValidator {
  public validate(content: string): string[] {
    try {
      JSON.parse(content);
      return [];
    } catch (error) {
      return [`not valid JSON: ${error instanceof Error ? error.message : String(error)}`];
    }
  }
}

class SlicesValidator implements OutputValidator {
  public validate(content: string, { repoNames }: { readonly repoNames: readonly string[] }): string[] {
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch (error) {
      return [`not valid JSON: ${error instanceof Error ? error.message : String(error)}`];
    }
    const parsed = parseSliceList(raw);
    if (!parsed.ok) {
      return parsed.errors.map(e => `${e.path !== '' ? `${e.path}: ` : ''}${e.message}`);
    }
    const known = new Set(repoNames);
    return parsed.value.slices.flatMap((slice, i) => (slice.repos ?? [])
      .filter(repo => !known.has(repo))
      .map(repo => `slices[${i}].repos: the run has no repo \`${repo}\``));
  }
}
