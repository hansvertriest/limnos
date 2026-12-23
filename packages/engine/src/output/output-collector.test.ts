import { describe, expect, it } from 'vitest';
import type { AgentStep, CommandStep } from '../schema/pipeline-schema.js';
import { OutputCollector } from './output-collector.js';
import type { OutputStore } from './output-collector.js';

function store(files: Record<string, string>): OutputStore & { files: Record<string, string> } {
  return {
    files,
    outputPath: (_id, node, file) => `/out/${node}/${file}`,
    readOutputFile: (_id, _node, file) => Promise.resolve(files[file]),
    writeOutputFile: (_id, node, file, content) => {
      files[file] = content;
      return Promise.resolve(`/out/${node}/${file}`);
    },
  };
}

const command = (outputs: CommandStep['outputs']): CommandStep => ({
  kind: 'command', id: 'c', run: 'x', cwd: 'workspace', outputs, git: { commit: 'auto' }, onFailure: 'stop',
});
const ok = { ok: true, durationMs: 1 } as const;

describe('OutputCollector', () => {
  it('records declared outputs that exist and validate', async () => {
    const collector = new OutputCollector(store({ 'a.md': '# a', 'b.json': '{"x":1}', 'c.bin': '' }));
    const step = command([{ name: 'a', file: 'a.md', type: 'md' }, { name: 'b', file: 'b.json', type: 'json' }, { name: 'c', file: 'c.bin' }]);
    expect(await collector.collect({ runId: 'r', node: 'c', step, result: ok, repoNames: [] }))
      .toEqual({ ok: true, outputs: { a: '/out/c/a.md', b: '/out/c/b.json', c: '/out/c/c.bin' } });
  });

  it('fails on missing files and invalid JSON, with every reason', async () => {
    const collector = new OutputCollector(store({ 'b.json': '{nope' }));
    const result = await collector.collect({ runId: 'r', node: 'c', step: command([{ name: 'a', file: 'a.md' }, { name: 'b', file: 'b.json', type: 'json' }]), result: ok, repoNames: [] });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors).toEqual([
      'output `a`: `a.md` was not produced',
      expect.stringMatching(/^output `b` \(b\.json\): not valid JSON/),
    ]);
  });

  it('validates a slice list, including its repo names', async () => {
    const slices = JSON.stringify({ slices: [{ id: 'one', title: 'One', description: '', repos: ['backend', 'mobile'] }] });
    const collector = new OutputCollector(store({ 's.json': slices }));
    const agent = { ...command([{ name: 'slices', file: 's.json', type: 'slices' }]), kind: 'agent', prompt: 'p', context: [] } as unknown as AgentStep;
    const result = await collector.collect({ runId: 'r', node: 'slice', step: agent, result: { ...ok, finalMessage: 'done' }, repoNames: ['backend'] });
    expect(!result.ok && result.errors).toEqual(['output `slices` (s.json): slices[0].repos: the run has no repo `mobile`']);
  });

  it('writes an agent\'s final message as its summary output', async () => {
    const files: Record<string, string> = {};
    const collector = new OutputCollector(store(files));
    const agent = { ...command([]), kind: 'agent', prompt: 'p', context: [] } as unknown as AgentStep;
    expect(await collector.collect({ runId: 'r', node: 'scope', step: agent, result: { ...ok, finalMessage: 'all done' }, repoNames: [] }))
      .toEqual({ ok: true, outputs: { summary: '/out/scope/summary.md' } });
    expect(files['summary.md']).toBe('all done');
  });

  it('fails a slicer whose list breaks the built-in slice contract', async () => {
    const slices = JSON.stringify({ slices: [
      { id: 'Bad Id', title: 'A', description: '' },
      { id: 'b', title: 'B', description: '', dependsOn: ['c'] },
      { id: 'c', title: 'C', description: '' },
    ] });
    const agent = { ...command([{ name: 'slices', file: 's.json', type: 'slices' }]), kind: 'agent', prompt: 'p', context: [] } as unknown as AgentStep;
    const result = await new OutputCollector(store({ 's.json': slices })).collect({ runId: 'r', node: 'slice', step: agent, result: ok, repoNames: ['backend'] });
    expect(!result.ok && result.errors).toEqual([
      'output `slices` (s.json): slices[0].id: A slice id must be kebab-case, e.g. `build-api`',
      'output `slices` (s.json): slices[1].dependsOn[0]: `c` is not an earlier slice; dependsOn may only name earlier slices',
    ]);
  });
});
