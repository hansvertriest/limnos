import { describe, expect, it } from 'vitest';
import type { EngineEvent, EventListener } from '@limnos/engine';
import { ProgressRenderer, cost, seconds } from './progress-renderer.js';
import type { ProgressLevel } from './progress-renderer.js';

const base = { runId: 'r1', time: 't' };
const events: EngineEvent[] = [
  { ...base, seq: 1, type: 'RunStarted', pipeline: 'demo', repos: ['a', 'b'], extraContext: 0 },
  { ...base, seq: 2, type: 'StepStarted', path: 'lint', kind: 'command' },
  { ...base, seq: 3, type: 'Log', path: 'lint', stream: 'stdout', text: 'one\ntwo\n' },
  { ...base, seq: 4, type: 'Committed', path: 'lint', repo: 'a', branch: 'limnos/r1/run', sha: 'abcdef123456', message: 'limnos(lint): x\n\nbody' },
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

  it('shows cost and turns of an agent step, and its tool calls apart from its text when verbose', () => {
    const agent: EngineEvent[] = [
      { ...base, seq: 1, type: 'StepStarted', path: 'scope', kind: 'agent' },
      { ...base, seq: 2, type: 'Message', path: 'scope', role: 'assistant', text: 'Writing the file.\n\nDone soon.' },
      { ...base, seq: 3, type: 'Message', path: 'scope', role: 'tool', text: 'Write /tmp/a/hello.txt' },
      { ...base, seq: 4, type: 'StepFinished', path: 'scope', durationMs: 4200, outputs: {}, costUsd: 0.0123, turns: 3 },
    ];
    const lines: string[] = [];
    const handle = {
      subscribe(listener: EventListener) {
        agent.forEach(listener);
        return () => undefined;
      },
    };
    new ProgressRenderer(line => lines.push(line), false).attach(handle, 'verbose');
    expect(lines).toEqual([
      '  ▸ scope  agent',
      '    │ Writing the file.',
      '    │ Done soon.',
      '    │ → Write /tmp/a/hello.txt',
      '  ✓ scope  4.2s  $0.0123  3 turns',
    ]);
  });

  it('formats cost with cents from a dollar up', () => {
    expect([cost(0), cost(0.0123), cost(2.5)]).toEqual(['$0.00', '$0.0123', '$2.50']);
  });

  it('colours only on a terminal', () => {
    expect(render('quiet', true).join('')).toContain('\u001b[31m');
    expect(render('quiet').join('')).not.toContain('\u001b[');
  });

  it('formats durations', () => {
    expect([seconds(450), seconds(65_000), seconds(7_200_000)]).toEqual(['0.5s', '1m05s', '2.0h']);
  });

  it('shows a rerun\'s parent and point, reused nodes dimmed and which components of a reused step changed', () => {
    const rerun: EngineEvent[] = [
      { ...base, seq: 1, type: 'RunStarted', pipeline: 'demo', repos: ['a'], parent: 'r0', from: 'build:02', mode: 'reforge', extraContext: 2 },
      { ...base, seq: 2, type: 'StepReused', path: 'scope', from: 'r0' },
      { ...base, seq: 3, type: 'Warning', path: 'scope', message: 'reused step `scope` changed since run r0: instructions, context', changed: ['instructions', 'context'] },
    ];
    const renderRerun = (color: boolean): string[] => {
      const lines: string[] = [];
      new ProgressRenderer(line => lines.push(line), color).attach({
        subscribe(listener: EventListener) {
          rerun.forEach(listener);
          return () => undefined;
        },
      }, 'default');
      return lines;
    };
    expect(renderRerun(false)).toEqual([
      'run r1  demo  repos a',
      '  rerun of r0 from build:02  mode reforge',
      '  extra context: 2 entries',
      '  = scope reused from r0',
      '  ! reused step `scope` changed since run r0: instructions, context',
      '    changed: instructions, context; its outputs are reused as they are',
    ]);
    expect(renderRerun(true)[3]).toBe('  \u001b[2m= scope reused from r0\u001b[0m');
  });

  it('prints a step\'s own warning under its node at every level, and counts them on the final line', () => {
    const warned: EngineEvent[] = [
      { ...base, seq: 1, type: 'StepStarted', path: 'build/02-auth/verify', kind: 'command' },
      { ...base, seq: 2, type: 'Warning', path: 'build/02-auth/verify', message: '3 tests skipped', source: 'step' },
      { ...base, seq: 3, type: 'Warning', path: 'scope', message: 'reused step changed' },
      { ...base, seq: 4, type: 'Warning', path: 'scope', message: 'too many open questions', source: 'step' },
      { ...base, seq: 5, type: 'RunFinished', durationMs: 2000, costUsd: 0 },
    ];
    const at = (level: ProgressLevel): string[] => {
      const lines: string[] = [];
      new ProgressRenderer(line => lines.push(line), false).attach({
        subscribe(listener: EventListener) {
          warned.forEach(listener);
          return () => undefined;
        },
      }, level);
      return lines;
    };
    expect(at('quiet')).toEqual([
      '      ⚠ build:02/verify: 3 tests skipped',
      '  ! reused step changed',
      '  ⚠ scope: too many open questions',
      '✓ run r1 succeeded in 2.0s  ⚠ 2 step warnings',
    ]);
    expect(at('default')).toContain('      ⚠ build:02/verify: 3 tests skipped');
  });

  it('counts a resumed run\'s step warnings from before the pause once, plus the new ones', () => {
    const resumed: EngineEvent[] = [
      { ...base, seq: 9, type: 'RunResumed', before: 'write-b' },
      { ...base, seq: 10, type: 'Warning', path: 'write-b', message: 'slow disk', source: 'step' },
      { ...base, seq: 11, type: 'RunFinished', durationMs: 2000, costUsd: 0 },
    ];
    const lines: string[] = [];
    new ProgressRenderer(line => lines.push(line), false).attach({
      subscribe(listener: EventListener) {
        resumed.forEach(listener);
        return () => undefined;
      },
    }, 'quiet', 2);
    expect(lines.at(-1)).toBe('✓ run r1 succeeded in 2.0s  ⚠ 3 step warnings');
  });
});
