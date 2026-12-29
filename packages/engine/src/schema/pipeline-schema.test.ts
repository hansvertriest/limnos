import { describe, expect, it } from 'vitest';
import { parsePipelineDraft, parseSliceList } from './pipeline-schema.js';

const repo = { app: { type: 'git', base: 'main' } };

function draft(steps: unknown[], extra: Record<string, unknown> = {}) {
  return parsePipelineDraft({ name: 'demo', inputs: repo, steps, ...extra });
}

function errorsOf(result: ReturnType<typeof parsePipelineDraft>) {
  return result.ok ? [] : result.errors.map(e => ({ code: e.code, path: e.path }));
}

describe('pipeline schema', () => {
  it('applies the defaults: commit auto, onFailure stop, cwd workspace, acceptEdits', () => {
    const result = draft([
      { id: 'plan', kind: 'agent', prompt: 'Plan.' },
      { id: 'test', kind: 'command', run: 'npm test' },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const [plan, test] = result.value.steps;
    expect(plan).toMatchObject({ kind: 'agent', git: { commit: 'auto' }, onFailure: 'stop', context: [], outputs: [] });
    expect(test).toMatchObject({ kind: 'command', cwd: 'workspace' });
    expect(result.value.defaults.permissionMode).toBe('acceptEdits');
    expect(result.value.inputs['app']).toEqual({ name: 'app', type: 'git', base: 'main', context: [] });
  });

  it('infers kind stack from foreach', () => {
    const result = draft([
      { id: 'slice', kind: 'agent', prompt: 'Slice.', outputs: [{ name: 'slices', file: 'slices.json', type: 'slices' }] },
      { id: 'build', foreach: { slices: { step: 'slice', output: 'slices' } }, steps: [{ id: 'impl', kind: 'agent', prompt: 'Go.' }] },
    ]);
    expect(result.ok && result.value.steps[1]?.kind).toBe('stack');
  });

  it('tags context sources by kind and normalises repo paths to a list', () => {
    const result = draft([{
      id: 'plan', kind: 'agent', prompt: 'Plan.',
      context: [{ input: 'scope' }, { repo: 'app', paths: 'src/**' }, { slices: 'all' }, { slice: 'previous', output: 'summary' }],
    }]);
    expect(result.ok && result.value.steps[0]?.kind === 'agent' && result.value.steps[0].context).toEqual([
      { source: 'input', input: 'scope' },
      { source: 'repo', repo: 'app', paths: ['src/**'] },
      { source: 'slices', slices: 'all' },
      { source: 'slice', slice: 'previous', output: 'summary' },
    ]);
  });

  it('rejects repo paths that reach outside the worktree', () => {
    const result = draft([{
      id: 'plan', kind: 'agent', prompt: 'Plan.',
      context: [{ repo: 'app', paths: '../secrets/**' }, { repo: 'app', paths: ['src/**', '/etc/*'] }, { repo: 'app', paths: 'src/../../x' }],
    }]);
    expect(errorsOf(result).map(e => e.path)).toEqual([
      'steps[0].context[0].paths',
      'steps[0].context[1].paths[1]',
      'steps[0].context[2].paths',
    ]);
  });

  it('takes repo context files on a git input, in the order written', () => {
    const result = parsePipelineDraft({ name: 'demo', inputs: { app: { type: 'git', base: 'main', context: ['context/repos/app/AGENTS.md', 'context/style.md'] } }, steps: [{ id: 'plan', kind: 'agent', prompt: 'Plan.' }] });
    expect(result.ok && result.value.inputs['app']?.type === 'git' && result.value.inputs['app'].context).toEqual(['context/repos/app/AGENTS.md', 'context/style.md']);
  });

  it('rejects repo context that is a glob, leaves the project, is listed twice or sits on a text or file input', () => {
    const steps = [{ id: 'plan', kind: 'agent', prompt: 'Plan.' }];
    const result = parsePipelineDraft({
      name: 'demo',
      inputs: {
        app: { type: 'git', base: 'main', context: ['context/*.md', '../x.md', '/etc/x.md', 'a.md', 'a.md'] },
        scope: { type: 'file', context: ['a.md'] },
        note: { type: 'text', context: ['a.md'] },
      },
      steps,
    });
    expect(errorsOf(result)).toEqual([
      { code: 'invalid-value', path: 'inputs.app.context[0]' },
      { code: 'invalid-value', path: 'inputs.app.context[1]' },
      { code: 'invalid-value', path: 'inputs.app.context[2]' },
      { code: 'invalid-value', path: 'inputs.app.context[4]' },
      { code: 'unsupported-key', path: 'inputs.scope.context' },
      { code: 'unsupported-key', path: 'inputs.note.context' },
    ]);
    expect(result.ok ? '' : result.errors.find(e => e.path === 'inputs.scope.context')?.message).toContain('belongs on a git input');
  });

  it('rejects the keys v1 leaves out, timeout included', () => {
    const result = draft([{ id: 'plan', kind: 'agent', prompt: 'Plan.', timeout: 60, retries: 1, when: 'x', checks: [] }], { budget: 5, mcpServers: {} });
    expect(errorsOf(result)).toEqual(expect.arrayContaining([
      { code: 'unsupported-key', path: 'steps[0].timeout' },
      { code: 'unsupported-key', path: 'steps[0].retries' },
      { code: 'unsupported-key', path: 'steps[0].when' },
      { code: 'unsupported-key', path: 'steps[0].checks' },
      { code: 'unsupported-key', path: 'budget' },
      { code: 'unsupported-key', path: 'mcpServers' },
    ]));
  });

  it('rejects context on a command step (q1 = A) and still checks the rest of the step', () => {
    const result = draft([{ id: 'lint', kind: 'command', context: [{ input: 'scope' }] }]);
    expect(errorsOf(result)).toEqual([
      { code: 'command-context', path: 'steps[0].context' },
      { code: 'missing-key', path: 'steps[0].run' },
    ]);
    expect(result.ok || result.errors[0]?.message).toContain('templates');
  });

  it('reports a missing or unknown kind on the kind key', () => {
    expect(errorsOf(draft([{ id: 'a', prompt: 'x' }]))).toEqual([{ code: 'missing-key', path: 'steps[0].kind' }]);
    expect(errorsOf(draft([{ id: 'a', kind: 'dyffle' }]))).toEqual([{ code: 'invalid-value', path: 'steps[0].kind' }]);
  });

  it('does not nest stacks', () => {
    const nested = { id: 'inner', foreach: { slices: { step: 's', output: 'o' } }, steps: [] };
    const result = draft([{ id: 'outer', foreach: { slices: { step: 's', output: 'o' } }, steps: [nested] }]);
    expect(errorsOf(result)).toEqual([{ code: 'nested-stack', path: 'steps[0].steps[0].foreach' }]);
  });

  it('requires kebab-case names and ids', () => {
    const result = parsePipelineDraft({ name: 'My Pipeline', inputs: { Scope: { type: 'file' } }, steps: [{ id: 'Plan', kind: 'agent', prompt: 'x' }] });
    expect(errorsOf(result)).toEqual([
      { code: 'invalid-value', path: 'name' },
      { code: 'invalid-value', path: 'inputs.Scope' },
      { code: 'invalid-value', path: 'steps[0].id' },
    ]);
  });

  it('checks the shape of a context source', () => {
    const result = draft([{ id: 'a', kind: 'agent', prompt: 'x', context: [{}, { input: 'a', file: 'b' }, { slice: 'previous' }, { slice: 'current', output: 'x' }] }]);
    expect(errorsOf(result)).toEqual([
      { code: 'missing-key', path: 'steps[0].context[0]' },
      { code: 'invalid-value', path: 'steps[0].context[1]' },
      { code: 'missing-key', path: 'steps[0].context[2].output' },
      { code: 'unknown-key', path: 'steps[0].context[3].output' },
    ]);
  });

  it('keeps output files inside the output dir', () => {
    const result = draft([{ id: 'a', kind: 'agent', prompt: 'x', outputs: [{ name: 'o', file: '../escape.md' }, { name: 'p', file: 'p.md', type: 'html' }] }]);
    expect(errorsOf(result)).toEqual([
      { code: 'invalid-value', path: 'steps[0].outputs[0].file' },
      { code: 'invalid-value', path: 'steps[0].outputs[1].type' },
    ]);
  });
});

describe('slice list schema', () => {
  it('accepts a valid list', () => {
    const result = parseSliceList({ slices: [
      { id: 'data-model', title: 'Data', description: 'd', repos: ['backend'] },
      { id: 'auth-api', title: 'Auth', description: 'd', dependsOn: ['data-model'] },
    ] });
    expect(result.ok).toBe(true);
  });

  it('rejects duplicate ids and dependsOn on later or unknown slices', () => {
    const result = parseSliceList({ slices: [
      { id: 'a', title: 'A', description: '', dependsOn: ['b'] },
      { id: 'b', title: 'B', description: '' },
      { id: 'b', title: 'B2', description: '' },
    ] });
    expect(result.ok ? [] : result.errors.map(e => [e.code, e.path])).toEqual([
      ['unknown-slice', 'slices[0].dependsOn[0]'],
      ['duplicate-id', 'slices[2].id'],
    ]);
  });
});
