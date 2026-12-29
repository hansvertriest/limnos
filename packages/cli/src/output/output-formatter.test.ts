import { describe, expect, it } from 'vitest';
import type { RerunPreview, StepRun } from '@limnos/engine';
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

  it('marks a patched node with its parent, the commits it replayed and the conflicts it resolved', () => {
    const patched: StepRun = {
      ...agent, path: 'build/02-api/implement', patchedFrom: 'r0', replayed: { a: ['1111111aaaa', '2222222bbbb'], b: [] }, resolvedConflicts: [{ repo: 'a', files: ['api.ts', 'model.ts'] }],
    };
    const lines = formatter.step(patched, []).split('\n');
    expect(lines[0]).toBe('      ✓ build/02-api/implement  agent  succeeded  patched from r0  4.2s  $0.0123  3 turns');
    expect(lines).toContain('          replayed a  1111111 2222222');
    expect(lines).toContain('          resolved conflict a  api.ts, model.ts');
    expect(lines.some(line => line.includes('replayed b'))).toBe(false);
  });

  it('shows a patch preview: patch and fresh actions and the commits to replay per repo', () => {
    const preview: RerunPreview = {
      parent: 'r0', mode: 'patch', from: 'build:02', pipeline: { name: 'p', file: '/project/p.yaml', snapshot: false },
      nodes: [
        { path: 'build', kind: 'stack', action: 'patch' },
        { path: 'build/02-api/implement', kind: 'agent', action: 'patch' },
        { path: 'build/03-new/implement', kind: 'agent', action: 'fresh' },
      ],
      restore: { a: { sha: 'aaaaaaaaaa', slices: [] } },
      replay: { a: [{ path: 'build/02-api/implement', commits: ['1111111aaaa'] }] },
      extraContext: [{ kind: 'text', note: 'rename' }],
      warnings: [],
    };
    const text = formatter.rerunPreview(preview);
    expect(text).toContain('mode patch');
    expect(text).toContain('      ~ build/02-api/implement  agent  patch');
    expect(text).toContain('      + build/03-new/implement  agent  fresh');
    expect(text).toContain('replay\n  a  build/02-api/implement  1 commit: 1111111');
    expect(formatter.rerunPreview({ ...preview, replay: {} })).toContain('replay\n  no commits to replay');
  });

  it('marks warned nodes and runs with their count, and lists step warnings in show apart from the engine\'s', () => {
    const warned: StepRun = { ...command, path: 'build/02-api/check', warnings: ['3 tests skipped', 'slow'] };
    expect(formatter.nodes([warned]).split('\n')).toEqual(['    ✓ build/02-api  slice  succeeded ⚠2', '      ✓ build/02-api/check  command  succeeded ⚠2  0.3s  exit 0']);
    expect(formatter.step(warned, [])).toContain('  ⚠ 3 tests skipped\n  ⚠ slow');
    const run = {
      formatVersion: 4, id: 'r1', pipeline: 'p', pipelineFile: '/p.yaml', inputs: {}, repos: {}, status: 'succeeded', startedAt: '2026-12-23T00:00:00Z', costUsd: 0, tokens: { input: 0, output: 0 },
      warnings: ['reused step `lint` changed since run r0: definition'], extraContext: [],
      stepWarnings: [{ path: 'scope', message: 'too many open questions' }, { path: 'build/02-api/check', message: '3 tests skipped' }],
    } as const;
    const text = formatter.run({ run, steps: [warned] }, undefined);
    expect(text).toContain('  warning: reused step `lint` changed since run r0: definition');
    expect(text).toContain('step warnings\n  ⚠ scope: too many open questions\n  ⚠ build:02/check: 3 tests skipped');
    const summary = { id: 'r1', pipeline: 'p', status: 'succeeded', hasExtraContext: false, startedAt: 't', costUsd: 0 } as const;
    const list = formatter.runList([{ ...summary, stepWarnings: 2 }, { ...summary, id: 'r2', stepWarnings: 0 }]);
    expect(list).toMatch(/r1 +p +succeeded ⚠2 /);
    expect(list).toMatch(/r2 +p +succeeded +-/);
  });
});

