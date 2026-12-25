import { describe, expect, it } from 'vitest';
import type { StepRun } from '@limnos/engine';
import { TextFormatter } from './output-formatter.js';

const agent: StepRun = {
  path: 'scope',
  kind: 'agent',
  status: 'succeeded',
  order: 1,
  durationMs: 4200,
  costUsd: 0.0123,
  turns: 3,
  tokens: { input: 1200, output: 340, cacheRead: 15000, cacheWrite: 800 },
  outputs: {},
  commits: {},
};

const command: StepRun = { path: 'lint', kind: 'command', status: 'succeeded', order: 2, durationMs: 300, exitCode: 0, outputs: {}, commits: {} };

describe('TextFormatter', () => {
  const formatter = new TextFormatter('/project');

  it('shows cost and turns next to an agent step, and its tokens in the step view', () => {
    const lines = formatter.step(agent, []).split('\n');
    expect(lines[0]).toBe('  ✓ scope  agent  succeeded  4.2s  $0.0123  3 turns');
    expect(lines[1]).toBe('      tokens  in 1,200  out 340  cache read 15,000  cache write 800');
    expect(formatter.transcript(agent, [])).toContain('tokens  in 1,200');
  });

  it('shows neither cost, turns nor tokens for a command step', () => {
    expect(formatter.step(command, []).split('\n')[0]).toBe('  ✓ lint  command  succeeded  0.3s  exit 0');
    expect(formatter.step(command, [])).not.toContain('tokens');
  });

  it('groups a stack\'s nodes under slice headers and lists slice branches in stack order', () => {
    const node = (path: string, status: StepRun['status'], order: number): StepRun => ({ path, kind: path === 'build' ? 'stack' : 'command', status, order, outputs: {}, commits: {} });
    const steps = [
      node('build', 'failed', 1), node('build/01-model/implement', 'succeeded', 1.2), node('build/02-api/implement', 'failed', 1.4), node('build/03-ui/implement', 'skipped', 1.6),
    ];
    const run = {
      formatVersion: 2, id: 'r1', pipeline: 'p', pipelineFile: '/p.yaml', inputs: {}, status: 'failed', startedAt: '2026-12-23T00:00:00Z', costUsd: 0, tokens: { input: 0, output: 0 }, warnings: [], extraContext: [],
      repos: { a: { name: 'a', path: '/a', base: 'main', baseSha: 'abc1234', worktree: '/project/ws/a', branch: 'limnos/r1/run' } },
    } as const;
    const refs = { a: { branch: 'limnos/r1/run', sha: 'aaaaaaa', slices: { '02-api': { branch: 'limnos/r1/02-api', sha: 'ccccccc' }, '01-model': { branch: 'limnos/r1/01-model', sha: 'bbbbbbb' } } } };
    const text = formatter.run({ run, steps }, refs);
    expect(text).toContain([
      '  ✗ build  stack  failed',
      '    ✓ build/01-model  slice  succeeded',
      '      ✓ build/01-model/implement  command  succeeded',
      '    ✗ build/02-api  slice  failed',
      '      ✗ build/02-api/implement  command  failed',
      '    - build/03-ui  slice  skipped',
      '      - build/03-ui/implement  command  skipped',
    ].join('\n'));
    expect(text).toContain('    01-model  limnos/r1/01-model @ bbbbbbb\n    02-api  limnos/r1/02-api @ ccccccc');
  });
});
