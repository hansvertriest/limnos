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
});
