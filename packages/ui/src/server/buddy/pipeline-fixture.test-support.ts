// A run's pipeline snapshot on disk, loaded by the real engine, behind a fake getRun: what the
// buddy's pipeline tests read.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine } from '@limnos/engine';
import type { Engine, Run, StepRun, TranscriptEntry } from '@limnos/engine';
import type { RunPipelineEngine } from './run-pipeline.js';

export const PIPELINE_YAML = `name: feature
description: Scope, build per slice, then test.
inputs:
  scope: { type: file, required: true }
  app: { type: git, base: main }
steps:
  - id: plan
    kind: agent
    instructions: context/plan.md
    prompt: Plan the work from the scope.
    context:
      - input: scope
    outputs:
      - { name: plan, file: plan.md, type: md }
  - id: slicer
    kind: agent
    prompt: Slice it.
    outputs:
      - { name: slices, file: slices.json, type: slices }
  - id: build
    foreach:
      slices: { step: slicer, output: slices }
    steps:
      - id: implement
        kind: agent
        instructions: context/implement.md
        prompt: Implement the slice.
        context:
          - slice: current
          - file: context/rules.md
  - id: test
    kind: command
    cwd: app
    run: npm test
`;

export interface PipelineFixture {
  readonly dir: string;
  readonly runDir: string;
  readonly snapshotDir: string;
  readonly projectDir: string;
  readonly engine: Engine;
  /** The engine with getRun and readTranscript faked over the snapshot. */
  readonly runEngine: RunPipelineEngine;
  remove(): Promise<void>;
}

export const NODE = (path: string, order: number, outputs: Record<string, string> = {}, status: StepRun['status'] = 'succeeded'): StepRun =>
  ({ path, kind: path === 'build' ? 'stack' : path === 'test' ? 'command' : 'agent', status, order, outputs, commits: {} });

/** A run `r` with its snapshot (pipeline.yaml and its files), a scope input and a few nodes. */
export async function pipelineFixture(transcripts: Record<string, TranscriptEntry[]> = {}): Promise<PipelineFixture> {
  const dir = await mkdtemp(join(tmpdir(), 'limnos-buddy-pipeline-'));
  const projectDir = join(dir, 'project');
  const runDir = join(dir, 'runs', 'r');
  const snapshotDir = join(runDir, 'pipeline');
  await mkdir(join(snapshotDir, 'context'), { recursive: true });
  await mkdir(join(projectDir, 'pipelines'), { recursive: true });
  await mkdir(join(projectDir, 'context'), { recursive: true });
  await mkdir(join(runDir, 'inputs'), { recursive: true });
  await mkdir(join(runDir, 'steps', 'plan', 'output'), { recursive: true });
  const files: Record<string, string> = {
    'pipeline.yaml': PIPELINE_YAML,
    'context/plan.md': 'Plan in small steps.\n',
    'context/implement.md': 'Implement the slice.\nWrite tests.\n',
    'context/rules.md': 'Rule one.\nRule two.\n',
  };
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(snapshotDir, path), text);
    await writeFile(join(projectDir, path === 'pipeline.yaml' ? 'pipelines/feature.yaml' : path), text);
  }
  await writeFile(join(runDir, 'inputs', 'scope.md'), '# Scope\nAdd discounts.\n');
  await writeFile(join(runDir, 'steps', 'plan', 'output', 'plan.md'), 'The plan.\n');
  const engine = createEngine({ projectRoot: projectDir, runsDir: join(dir, 'runs') });
  const run = {
    id: 'r',
    pipeline: 'feature',
    pipelineFile: join(projectDir, 'pipelines', 'feature.yaml'),
    status: 'succeeded',
    inputs: { scope: { type: 'file', source: 'docs/scope.md', path: join(runDir, 'inputs', 'scope.md') } },
  } as unknown as Run;
  const nodes = [
    NODE('plan', 1, { plan: join(runDir, 'steps', 'plan', 'output', 'plan.md') }),
    NODE('slicer', 2),
    NODE('build', 3),
    NODE('build/01-model/implement', 3.1),
    NODE('build/02-api/implement', 3.2),
    NODE('test', 4, {}, 'failed'),
  ];
  const runEngine: RunPipelineEngine = {
    getRun: id => Promise.resolve(id === 'r' ? { run, steps: nodes } : undefined),
    getRunPipeline: id => id === 'r' ? engine.loadPipelineFolder(snapshotDir) : Promise.resolve(undefined),
    readTranscript: (id, step) => {
      const key = `${step.step}${step.slice !== undefined ? `:${'index' in step.slice ? step.slice.index : step.slice.id}` : ''}${step.subStep !== undefined ? `/${step.subStep}` : ''}`;
      return Promise.resolve(id === 'r' ? transcripts[key] : undefined);
    },
  };
  return { dir, runDir, snapshotDir, projectDir, engine, runEngine, remove: () => rm(dir, { recursive: true, force: true }) };
}
