import { describe, expect, it } from 'vitest';
import type { EngineEvent, EventListener } from '@limnos/engine';
import { ProgressRenderer, seconds } from './progress-renderer.js';
import type { ProgressLevel } from './progress-renderer.js';

const base = { runId: 'r1', time: 't' };
const events: EngineEvent[] = [
  { ...base, seq: 1, type: 'RunStarted', pipeline: 'demo', repos: ['a', 'b'] },
  { ...base, seq: 2, type: 'StepStarted', path: 'lint', kind: 'command' },
  { ...base, seq: 3, type: 'Log', path: 'lint', stream: 'stdout', text: 'one\ntwo\n' },
  { ...base, seq: 4, type: 'Committed', path: 'lint', repo: 'a', branch: 'limnos/r1', sha: 'abcdef123456', message: 'limnos(lint): x\n\nbody' },
  { ...base, seq: 5, type: 'StepFinished', path: 'lint', durationMs: 1200, outputs: {} },
  { ...base, seq: 6, type: 'StepFailed', path: 'build/02-auth/verify', error: 'exit 1', durationMs: 50 },
  { ...base, seq: 7, type: 'RunFailed', path: 'build/02-auth/verify', error: 'exit 1', durationMs: 2000 },
];

function render(level: ProgressLevel, color = false): string[] {
  const lines: string[] = [];
  const handle = {
    subscribe(listener: EventListener) {
      events.forEach(listener);
      return () => undefined;
    },
  };
  new ProgressRenderer(line => lines.push(line), color).attach(handle, level);
  return lines;
}

describe('ProgressRenderer', () => {
  it('prints one line per step event, indented by step-path', () => {
    expect(render('default')).toEqual([
      'run r1  demo  repos a, b',
      '  ▸ lint  command',
      '    ↳ a  abcdef1  limnos(lint): x',
      '  ✓ lint  1.2s',
      '      ✗ build/02-auth/verify  0.1s  exit 1',
      '✗ run r1 failed at build/02-auth/verify after 2.0s: exit 1',
    ]);
  });

  it('streams output when verbose and only failures and the result when quiet', () => {
    expect(render('verbose')).toContain('    │ two');
    expect(render('quiet')).toEqual([
      '      ✗ build/02-auth/verify  0.1s  exit 1',
      '✗ run r1 failed at build/02-auth/verify after 2.0s: exit 1',
    ]);
  });

  it('colours only on a terminal', () => {
    expect(render('quiet', true).join('')).toContain('\u001b[31m');
    expect(render('quiet').join('')).not.toContain('\u001b[');
  });

  it('formats durations', () => {
    expect([seconds(450), seconds(65_000), seconds(7_200_000)]).toEqual(['0.5s', '1m05s', '2.0h']);
  });
});
