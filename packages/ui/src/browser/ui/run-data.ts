import type { Pipeline, RunPipeline, Slice } from '../../contract/ui-api-contract';
import { pathParts } from '../presentation/node-presentation';
import { tooLargeText } from '../presentation/output-presentation';
import { api } from '../services';
import type { RunViewState } from '../state/run-view-state';
import { useResource } from './use-resource';
import type { Resource } from './use-resource';

/** A step as written in a loaded pipeline (read-only), and a stack's sub-step. */
export type StepDef = Pipeline['steps'][number];
export type SubStepDef = Extract<StepDef, { kind: 'stack' }>['steps'][number];
export type OutputDef = Extract<StepDef, { kind: 'agent' }>['outputs'][number];
export type ContextSourceDef = Extract<StepDef, { kind: 'agent' }>['context'][number];

/** The run's snapshot pipeline, read once per run. */
export function useRunPipeline(runId: string): Resource<RunPipeline> {
  return useResource(`pipeline:${runId}`, () => api.getRunPipeline(runId));
}

/** The pipeline of a loaded run pipeline resource, or undefined. */
export function pipelineOf(resource: Resource<RunPipeline>): Pipeline | undefined {
  return resource.kind === 'ready' && resource.value.valid ? resource.value.pipeline : undefined;
}

/** The step as written for a node path (a stack's sub-step for `build/02-x/implement`). */
export function stepDefinition(pipeline: Pipeline | undefined, path: string): StepDef | SubStepDef | undefined {
  if (pipeline === undefined) {
    return undefined;
  }
  const parts = pathParts(path);
  const step = pipeline.steps.find(s => s.id === parts.step);
  if (parts.sub === undefined || step?.kind !== 'stack') {
    return step;
  }
  return step.steps.find(s => s.id === parts.sub);
}

/** A node's declared outputs, the implicit `summary` of an agent step included. */
export function declaredOutputs(definition: StepDef | SubStepDef | undefined): readonly OutputDef[] {
  if (definition === undefined || definition.kind === 'stack') {
    return [];
  }
  const outputs = [...definition.outputs];
  if (definition.kind === 'agent' && !outputs.some(o => o.name === 'summary')) {
    outputs.push({ name: 'summary', file: 'summary.md', type: 'md' });
  }
  return outputs;
}

/**
 * The slices of a stack, from the slice list its `foreach` names (read when that step has
 * produced it). Empty while it hasn't.
 */
export function useSlices(state: RunViewState, pipeline: Pipeline | undefined, stack: string): Resource<readonly Slice[]> {
  const definition = pipeline?.steps.find(s => s.id === stack);
  const source = definition?.kind === 'stack' ? definition.foreach.slices : undefined;
  const producer = source === undefined ? undefined : state.nodes.find(n => n.path === source.step);
  const ready = producer !== undefined && Object.hasOwn(producer.outputs, source?.output ?? '');
  const key = source !== undefined && ready ? `slices:${state.run.id}:${source.step}:${source.output}:${producer.status}` : null;
  const resource = useResource(key, async () => {
    if (source === undefined) {
      return [];
    }
    const output = await api.readOutput(state.run.id, source.step, source.output);
    if (output.tooLarge !== undefined) {
      throw new Error(`Can't read the slice list. ${tooLargeText(output.tooLarge)}`);
    }
    const parsed = JSON.parse(output.text) as { slices?: Slice[] } | Slice[];
    return Array.isArray(parsed) ? parsed : parsed.slices ?? [];
  });
  return key === null ? { kind: 'ready', value: [] } : resource;
}

/** The slice a slice key names (`02-auth-api` → the slice with id `auth-api`). */
export function sliceFor(slices: Resource<readonly Slice[]>, key: string): Slice | undefined {
  if (slices.kind !== 'ready') {
    return undefined;
  }
  const id = key.replace(/^\d+-/, '');
  return slices.value.find(s => s.id === id);
}

/** The last path segment: the file name of an output. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}
