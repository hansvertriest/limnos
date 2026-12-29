import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stepPathCodec } from '@limnos/engine';
import type { OutputReaders, StepPath } from '@limnos/engine';
import { RunPipelines } from '../buddy/run-pipeline.js';
import { pipelineFixture } from '../buddy/pipeline-fixture.test-support.js';
import type { PipelineFixture } from '../buddy/pipeline-fixture.test-support.js';
import { StepReview, sha256 } from './step-review.js';
import type { StepReviewEngine, StepTexts } from './step-review.js';
import { ShownFiles } from '../shown-file.js';
import type { ShownContextFile } from '../shown-file.js';

const key = (step: StepPath): string => stepPathCodec.format(step, 'user');

/** Guarded reads over a fake output reader: a text over `limit` bytes is too large to show. */
function textsOver(read: StepReviewEngine['readOutput'], context: (step: StepPath) => ShownContextFile[] = () => [], limit = 1000): StepTexts {
  return {
    files: new ShownFiles(limit),
    output: async (id, step, name) => {
      const text = await read(id, step, name);
      if (text === undefined) {
        return { kind: 'missing' };
      }
      const bytes = Buffer.byteLength(text, 'utf8');
      return bytes > limit ? { kind: 'tooLarge', tooLarge: { bytes, limit } } : { kind: 'text', text, bytes };
    },
    context: (_id, step) => Promise.resolve(context(step)),
  };
}

const OUTPUTS: Record<string, string> = {
  'plan plan': 'The plan.\nStep two.\n',
  'plan summary': 'Planned.',
  'slicer slices': JSON.stringify({ slices: [{ id: 'model', title: 'The model', description: '' }, { id: 'api', title: 'The API', description: '' }] }),
  'build:01/implement summary': 'Model done.',
  'build:02/implement summary': 'API done.',
};

const READERS: OutputReaders[] = [
  { output: { step: 'plan', name: 'plan' }, readers: [{ step: 'build', subStep: 'implement', how: 'template' }, { step: 'test', how: 'template' }] },
  { output: { step: 'slicer', name: 'slices' }, readers: [{ step: 'build', how: 'foreach' }] },
  { output: { step: 'build', subStep: 'implement', name: 'summary' }, readers: [{ step: 'build', subStep: 'implement', how: 'context' }] },
];

describe('StepReview', () => {
  let fixture: PipelineFixture;
  let review: StepReview;
  let reads: number;

  beforeEach(async () => {
    fixture = await pipelineFixture();
    reads = 0;
    const engine: StepReviewEngine = {
      getRun: id => fixture.runEngine.getRun(id),
      getNodes: () => Promise.resolve([]),
      readOutput: (id, step, name) => {
        reads++;
        return Promise.resolve(id === 'r' ? OUTPUTS[`${key(step)} ${name}`] : undefined);
      },
      outputReaders: id => Promise.resolve(id === 'r' ? READERS : undefined),
    };
    const context = (step: StepPath): ShownContextFile[] => key(step) === 'build:01/implement'
      ? [{ label: 'current slice', path: '/ctx/slice.json', shown: { kind: 'text', text: '{"id":"model"}', bytes: 14 } }]
      : [];
    const pipelines = new RunPipelines(fixture.runEngine);
    review = new StepReview(engine, pipelines, { prSteps: () => Promise.resolve([{ id: 'app', steps: ['build/01-model/implement'] }, { id: 'app:2', steps: ['build/02-api/implement', 'test'] }]) }, textsOver(engine.readOutput, context));
  });

  afterEach(() => fixture.remove());

  it('lists agent nodes with their outputs, stacks as groups of slices, and leaves out commands without outputs', async () => {
    const list = await review.list('r');
    expect(list?.entries.map(e => e.path)).toEqual(['plan', 'slicer', 'build']);
    const plan = list?.entries[0];
    expect(plan?.type === 'node' && plan.outputs).toEqual([
      { name: 'plan', type: 'md', exists: true, hash: sha256(OUTPUTS['plan plan'] ?? ''), size: 20, viewed: false, comments: 0 },
      { name: 'summary', type: 'summary', exists: true, hash: sha256('Planned.'), size: 8, viewed: false, comments: 0 },
    ]);
    const slicer = list?.entries[1];
    expect(slicer?.type === 'node' && slicer.outputs.map(o => [o.name, o.type])).toEqual([['slices', 'slices'], ['summary', 'summary']]);
    const build = list?.entries[2];
    expect(build?.type === 'stack' && build.slices.map(s => [s.key, s.label, s.title, s.nodes.map(n => n.label)])).toEqual([
      ['01-model', 'build:01', 'The model', ['build:01/implement']],
      ['02-api', 'build:02', 'The API', ['build:02/implement']],
    ]);
    expect(list?.progress).toEqual({ viewed: 0, present: 5 });
  });

  it('lists a step that didn\'t run with its outputs absent, without reading them', async () => {
    const pending: StepReviewEngine['getRun'] = async id => {
      const found = await fixture.runEngine.getRun(id);
      return found && { ...found, steps: found.steps.map(s => s.path === 'plan' ? { ...s, status: 'pending' as const, outputs: {} } : s) };
    };
    const pipelines = new RunPipelines({ ...fixture.runEngine, getRun: pending });
    const engine: StepReviewEngine = { getRun: pending, getNodes: () => Promise.resolve([]), readOutput: (_id, step, name) => {
      reads += key(step) === 'plan' ? 1 : 0;
      return Promise.resolve(OUTPUTS[`${key(step)} ${name}`]);
    }, outputReaders: () => Promise.resolve([]) };
    const list = await new StepReview(engine, pipelines, { prSteps: () => Promise.resolve([]) }, textsOver(engine.readOutput)).list('r');
    const plan = list?.entries[0];
    expect(plan?.type === 'node' && [plan.path, plan.status, plan.outputs.map(o => [o.name, o.exists])]).toEqual(['plan', 'pending', [['plan', false], ['summary', false]]]);
    expect(reads).toBe(0);
    expect(list?.progress.present).toBe(3);
  });

  it('lists an output over the shown limit with its size and no hash, and reads it as too large', async () => {
    const pipelines = new RunPipelines(fixture.runEngine);
    const engine: StepReviewEngine = {
      getRun: id => fixture.runEngine.getRun(id),
      getNodes: () => Promise.resolve([]),
      readOutput: (_id, step, name) => Promise.resolve(OUTPUTS[`${key(step)} ${name}`]),
      outputReaders: () => Promise.resolve([]),
    };
    const big = new StepReview(engine, pipelines, { prSteps: () => Promise.resolve([]) }, textsOver(engine.readOutput, () => [], 10));
    const plan = (await big.list('r'))?.entries[0];
    expect(plan?.type === 'node' && plan.outputs[0]).toEqual({ name: 'plan', type: 'md', exists: true, size: 20, tooLarge: { bytes: 20, limit: 10 }, viewed: false, comments: 0 });
    expect(plan?.type === 'node' && plan.outputs[1]?.tooLarge).toBeUndefined();
    expect(await big.output('r', 'plan', 'plan')).toEqual({ type: 'md', tooLarge: { bytes: 20, limit: 10 } });
    expect(await big.hashOf('r', 'plan', 'plan')).toBeUndefined();
    // It can't be viewed, so the outputs progress doesn't count it.
    const listed = (await big.list('r'))?.entries.flatMap(entry => entry.type === 'node' ? entry.outputs : entry.slices.flatMap(slice => slice.nodes.flatMap(node => node.outputs))) ?? [];
    expect(listed.some(output => output.tooLarge !== undefined)).toBe(true);
    expect((await big.list('r'))?.progress.present).toBe(listed.filter(output => output.exists && output.tooLarge === undefined).length);
  });

  it('answers undefined for an unknown run', async () => {
    expect(await review.list('nope')).toBeUndefined();
    expect(await review.node('nope', 'plan')).toBeUndefined();
  });

  it('reads one output with its type and hash, and caches the hash per node state', async () => {
    expect(await review.output('r', 'plan', 'plan')).toEqual({ text: OUTPUTS['plan plan'], type: 'md', hash: sha256(OUTPUTS['plan plan'] ?? '') });
    expect(await review.output('r', 'plan', 'nope')).toBeUndefined();
    const before = reads;
    expect(await review.hashOf('r', 'plan', 'plan')).toBe(sha256(OUTPUTS['plan plan'] ?? ''));
    expect(reads).toBe(before);
    expect(await review.hashOf('r', 'test', 'summary')).toBeUndefined();
  });

  it('tells how a node was made: its definition, context and the readers of each output with their PRs', async () => {
    const plan = await review.node('r', 'plan');
    expect(plan).toMatchObject({
      label: 'plan',
      kind: 'agent',
      instructions: { path: 'context/plan.md', text: 'Plan in small steps.\n' },
      permissionMode: 'acceptEdits',
      transcript: 'plan',
    });
    expect(plan).toMatchObject({ prompt: 'Plan the work from the scope.', promptAsWritten: true });
    expect(plan?.context.map(c => c.label)).toEqual(['input scope']);
    expect(plan?.outputs.find(o => o.name === 'plan')?.readers).toEqual([
      { path: 'build/01-model/implement', label: 'build:01/implement', how: 'template', prs: ['app'] },
      { path: 'build/02-api/implement', label: 'build:02/implement', how: 'template', prs: ['app:2'] },
      { path: 'test', label: 'test', how: 'template', prs: ['app:2'] },
    ]);
  });

  it('keeps a reader inside the same stack only for the same or the next slice', async () => {
    const first = await review.node('r', 'build/01-model/implement');
    expect(first?.outputs.find(o => o.name === 'summary')?.readers.map(r => r.path)).toEqual(['build/02-api/implement']);
    expect(first?.context.map(c => c.label)).toEqual(['file context/rules.md', 'current slice']);
    expect(first?.context[1]).toMatchObject({ text: '{"id":"model"}', index: 0 });
    expect(first).toMatchObject({ prompt: 'Implement the slice.', promptAsWritten: true });
    const slicer = await review.node('r', 'slicer');
    expect(slicer?.outputs.find(o => o.name === 'slices')?.readers).toEqual([{ path: 'build', label: 'build', how: 'foreach', prs: [] }]);
  });

  it('tells a command node by its command', async () => {
    expect(await review.node('r', 'test')).toMatchObject({ kind: 'command', command: 'npm test', context: [], outputs: [] });
  });
});
