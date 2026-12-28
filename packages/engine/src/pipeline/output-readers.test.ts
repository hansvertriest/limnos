import { describe, expect, it } from 'vitest';
import { parsePipelineDraft } from '../schema/pipeline-schema.js';
import { TemplateEngine } from '../template/template-engine.js';
import { OutputReaderIndex } from './output-readers.js';
import type { OutputReaders } from './output-readers.js';
import type { Pipeline } from './pipeline.js';

const index = new OutputReaderIndex(new TemplateEngine());

function pipelineOf(steps: unknown[]): Pipeline {
  const draft = parsePipelineDraft({ name: 'demo', inputs: { scope: { type: 'file' }, backend: { type: 'git', base: 'main' } }, steps });
  if (!draft.ok) {
    throw new Error(`schema errors: ${JSON.stringify(draft.errors)}`);
  }
  return { ...draft.value, sourceFile: '/root/pipelines/demo.yaml', referencedFiles: [] };
}

function readersOf(result: OutputReaders[], step: string, name: string, subStep?: string) {
  return result.find(r => r.output.step === step && r.output.subStep === subStep && r.output.name === name)?.readers;
}

const slicer = { id: 'slice', kind: 'agent', prompt: 'Slice.', outputs: [{ name: 'slices', file: 'slices.json', type: 'slices' }] };

describe('output readers', () => {
  it('lists every output, the implicit summary included, even when nothing reads it', () => {
    const result = index.readersOf(pipelineOf([
      { id: 'scope', kind: 'agent', prompt: 'Go.', outputs: [{ name: 'plan', file: 'plan.md', type: 'md' }] },
      { id: 'lint', kind: 'command', run: 'true', outputs: [] },
    ]));
    expect(result.map(r => `${r.output.step}.${r.output.name}`)).toEqual(['scope.plan', 'scope.summary']);
    expect(readersOf(result, 'scope', 'plan')).toEqual([]);
  });

  it('finds readers by context source and by template variable, in run order', () => {
    const result = index.readersOf(pipelineOf([
      { id: 'scope', kind: 'agent', prompt: 'Go.', outputs: [{ name: 'plan', file: 'plan.md', type: 'md' }] },
      { id: 'review', kind: 'agent', prompt: 'Review.', context: [{ step: 'scope', output: 'plan' }] },
      { id: 'report', kind: 'command', run: 'cat {{steps.scope.outputs.plan}} {{ steps.review.outputs.summary }}' },
      { id: 'all', kind: 'agent', prompt: 'See {{steps.scope.outputs.plan}}.', context: [{ step: 'scope' }] },
    ]));
    expect(readersOf(result, 'scope', 'plan')).toEqual([
      { step: 'review', how: 'context' },
      { step: 'report', how: 'template' },
      { step: 'all', how: 'template' },
      { step: 'all', how: 'context' },
    ]);
    expect(readersOf(result, 'scope', 'summary')).toEqual([{ step: 'all', how: 'context' }]);
    expect(readersOf(result, 'review', 'summary')).toEqual([{ step: 'report', how: 'template' }]);
  });

  it('walks stacks: foreach, sibling sub-steps, slice sources and readers of a stack output', () => {
    const result = index.readersOf(pipelineOf([
      slicer,
      {
        id: 'build',
        foreach: { slices: { step: 'slice', output: 'slices' } },
        steps: [
          { id: 'implement', kind: 'agent', prompt: 'Build.', outputs: [{ name: 'notes', file: 'notes.md', type: 'md' }], context: [{ slices: 'all' }, { slice: 'previous', output: 'notes' }] },
          { id: 'check', kind: 'agent', prompt: 'Check {{steps.implement.outputs.notes}}.' },
        ],
      },
      { id: 'wrap', kind: 'agent', prompt: 'Wrap.', context: [{ step: 'build', output: 'notes' }] },
    ]));
    expect(readersOf(result, 'slice', 'slices')).toEqual([
      { step: 'build', how: 'foreach' },
      { step: 'build', subStep: 'implement', how: 'context' },
    ]);
    expect(readersOf(result, 'build', 'notes', 'implement')).toEqual([
      { step: 'build', subStep: 'implement', how: 'context' },
      { step: 'build', subStep: 'check', how: 'template' },
      { step: 'wrap', how: 'context' },
    ]);
  });
});
