import { describe, expect, it } from 'vitest';
import type { FileSystem } from '../config/engine-config.js';
import { parsePipelineDraft } from '../schema/pipeline-schema.js';
import { TemplateEngine } from '../template/template-engine.js';
import { PipelineValidator } from './pipeline-validator.js';
import { defaultRules } from './rules/default-rules.js';

class FakeFileSystem implements FileSystem {
  constructor(private readonly files: ReadonlySet<string>) {}

  public readText(): Promise<string> {
    return Promise.resolve('');
  }

  public exists(path: string): Promise<boolean> {
    return Promise.resolve(this.files.has(path));
  }
}

const validator = new PipelineValidator(defaultRules(new FakeFileSystem(new Set(['/root/context/a.md'])), new TemplateEngine()));
const inputs = { scope: { type: 'file' }, backend: { type: 'git', base: 'main' } };
const slicer = { id: 'slice', kind: 'agent', prompt: 'Slice.', outputs: [{ name: 'slices', file: 'slices.json', type: 'slices' }] };

async function check(steps: unknown[], pipelineInputs: unknown = inputs): Promise<[string, string][]> {
  const draft = parsePipelineDraft({ name: 'demo', inputs: pipelineInputs, steps });
  if (!draft.ok) {
    throw new Error(`schema errors: ${JSON.stringify(draft.errors)}`);
  }
  const errors = await validator.validate(draft.value, '/root');
  return errors.map(e => [e.code, e.path]);
}

function agent(id: string, extra: Record<string, unknown> = {}) {
  return { id, kind: 'agent', prompt: 'Go.', ...extra };
}

function stack(id: string, steps: unknown[], output = 'slices') {
  return { id, foreach: { slices: { step: 'slice', output } }, steps };
}

describe('pipeline validator', () => {
  it('accepts a valid pipeline', async () => {
    expect(await check([
      slicer,
      stack('build', [
        agent('implement', { instructions: 'context/a.md', context: [{ slice: 'current' }, { slice: 'previous', output: 'summary' }, { slices: 'all' }, { step: 'slice', output: 'slices' }] }),
        { id: 'verify', kind: 'command', run: 'test -f {{steps.implement.outputs.summary}}', cwd: 'backend' },
      ]),
      agent('report', { context: [{ step: 'build', output: 'summary' }, { input: 'scope' }, { repo: 'backend', paths: 'src/**' }] }),
    ])).toEqual([]);
  });

  it('requires at least one repo', async () => {
    expect(await check([agent('a')], { scope: { type: 'file' } })).toEqual([['no-repo', 'inputs']]);
  });

  it('requires unique ids, sub-steps included', async () => {
    expect(await check([slicer, stack('build', [agent('slice')]), agent('build')])).toEqual([
      ['duplicate-id', 'steps[1].steps[0].id'],
      ['duplicate-id', 'steps[2].id'],
    ]);
  });

  it('lets step sources point only backwards', async () => {
    expect(await check([
      agent('a', { context: [{ step: 'b' }, { step: 'a' }, { step: 'nope' }] }),
      agent('b'),
    ])).toEqual([
      ['forward-reference', 'steps[0].context[0].step'],
      ['forward-reference', 'steps[0].context[1].step'],
      ['unknown-step', 'steps[0].context[2].step'],
    ]);
  });

  it('checks the output a step source names, including a stack\'s aggregated outputs', async () => {
    expect(await check([
      slicer,
      stack('build', [agent('implement')]),
      agent('report', { context: [{ step: 'slice', output: 'nope' }, { step: 'build', output: 'summary' }, { step: 'build', output: 'nope' }] }),
    ])).toEqual([
      ['unknown-output', 'steps[2].context[0].output'],
      ['unknown-output', 'steps[2].context[2].output'],
    ]);
  });

  it('hides sub-steps from outside their stack and the stack from its sub-steps', async () => {
    expect(await check([
      slicer,
      stack('build', [agent('implement', { context: [{ step: 'build' }] })]),
      agent('report', { context: [{ step: 'implement' }] }),
    ])).toEqual([
      ['forward-reference', 'steps[1].steps[0].context[0].step'],
      ['unknown-step', 'steps[2].context[0].step'],
    ]);
  });

  it('allows slice sources only inside a stack', async () => {
    expect(await check([agent('a', { context: [{ slice: 'current' }, { slices: 'all' }] })])).toEqual([
      ['slice-outside-stack', 'steps[0].context[0].slice'],
      ['slice-outside-stack', 'steps[0].context[1].slices'],
    ]);
  });

  it('reads slice: previous from the step\'s own outputs', async () => {
    expect(await check([slicer, stack('build', [
      { id: 'test', kind: 'command', run: 'npm test' },
      agent('fix', { context: [{ slice: 'previous', output: 'log' }] }),
    ])])).toEqual([['unknown-output', 'steps[1].steps[1].context[0].output']]);
  });

  it('points foreach at an earlier output of type slices', async () => {
    const plan = agent('plan', { outputs: [{ name: 'plan', file: 'plan.json', type: 'json' }] });
    expect(await check([slicer, plan, { ...stack('a', [agent('x')]), foreach: { slices: { step: 'plan', output: 'plan' } } }]))
      .toEqual([['invalid-foreach', 'steps[2].foreach.slices.output']]);
    expect(await check([slicer, stack('a', [agent('x')], 'nope')])).toEqual([['unknown-output', 'steps[1].foreach.slices.output']]);
    expect(await check([{ ...stack('a', [agent('x')]), foreach: { slices: { step: 'later', output: 'slices' } } }, { ...slicer, id: 'later' }]))
      .toEqual([['forward-reference', 'steps[0].foreach.slices.step']]);
  });

  it('checks repo names in context and cwd', async () => {
    expect(await check([
      agent('a', { context: [{ repo: 'frontend', paths: '**' }, { input: 'backend' }, { input: 'nope' }] }),
      { id: 'b', kind: 'command', run: 'ls', cwd: 'frontend' },
      { id: 'c', kind: 'command', run: 'ls', cwd: 'output' },
    ])).toEqual([
      ['unknown-repo', 'steps[0].context[0].repo'],
      ['unknown-input', 'steps[0].context[1].input'],
      ['unknown-input', 'steps[0].context[2].input'],
      ['unknown-repo', 'steps[1].cwd'],
    ]);
  });

  it('checks output names: unique, summary and summary.md reserved on agents, slices only on agents', async () => {
    expect(await check([
      agent('a', { outputs: [{ name: 'x', file: 'x.md' }, { name: 'x', file: 'y.md' }, { name: 'summary', file: 's.md' }, { name: 'notes', file: './summary.md' }] }),
      { id: 'b', kind: 'command', run: 'ls', outputs: [{ name: 'summary', file: 'summary.md' }, { name: 'list', file: 'l.json', type: 'slices' }] },
    ])).toEqual([
      ['duplicate-output', 'steps[0].outputs[1].name'],
      ['reserved-output', 'steps[0].outputs[2].name'],
      ['reserved-output', 'steps[0].outputs[3].file'],
      ['slices-output-not-agent', 'steps[1].outputs[1].type'],
    ]);
  });

  it('checks that instructions and file sources exist under the project root', async () => {
    expect(await check([agent('a', { instructions: 'context/a.md', context: [{ file: 'context/b.md' }] }), agent('b', { instructions: 'nope.md' })])).toEqual([
      ['file-not-found', 'steps[0].context[0].file'],
      ['file-not-found', 'steps[1].instructions'],
    ]);
  });

  it('checks that a git input\'s repo context files exist under the project root', async () => {
    expect(await check([agent('a')], { backend: { type: 'git', base: 'main', context: ['context/a.md', 'context/repos/backend/AGENTS.md'] } })).toEqual([
      ['file-not-found', 'inputs.backend.context[1]'],
    ]);
  });

  it('rejects instructions and file sources outside the project root', async () => {
    expect(await check([agent('a', { instructions: '/etc/hosts', context: [{ file: '../x.md' }, { file: 'context/../../y.md' }] })])).toEqual([
      ['file-outside-project', 'steps[0].instructions'],
      ['file-outside-project', 'steps[0].context[0].file'],
      ['file-outside-project', 'steps[0].context[1].file'],
    ]);
  });

  it('checks template variables against the step\'s position', async () => {
    expect(await check([
      agent('a', { prompt: '{{steps.b.outputs.summary}} {{slice.id}} {{repos.frontend.path}}' }),
      agent('b', { prompt: '{{steps.a.outputs.summary}} {{repos.backend.path}} {{inputs.scope}}' }),
      { id: 'c', kind: 'command', run: 'cat {{steps.b.outputs.summary}} {{inputs.nope}}' },
    ])).toEqual([
      ['unknown-template-variable', 'steps[0].prompt'],
      ['unknown-template-variable', 'steps[0].prompt'],
      ['unknown-template-variable', 'steps[0].prompt'],
      ['unknown-template-variable', 'steps[2].run'],
    ]);
  });
});
