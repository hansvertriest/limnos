import { describe, expect, it } from 'vitest';
import { StepWarnings, WARNING_MAX_LENGTH, WARNINGS_PER_NODE } from './step-warnings.js';

describe('StepWarnings', () => {
  it('trims a warning and collapses it to one line', () => {
    const collector = new StepWarnings().open('scope');
    expect(collector.add('  too many\n\topen   questions \n')).toEqual({ kept: true, message: 'too many open questions' });
    expect(collector.list()).toEqual(['too many open questions']);
    expect(collector.path).toBe('scope');
  });

  it('drops empty texts and duplicates, saying why', () => {
    const collector = new StepWarnings().open('scope');
    expect(collector.add(' \n ')).toEqual({ kept: false, reason: 'the warning is empty' });
    collector.add('slow');
    expect(collector.add(' slow\n')).toEqual({ kept: false, reason: 'this warning was already recorded' });
    expect(collector.list()).toEqual(['slow']);
  });

  it('cuts a long warning with an ellipsis at the cap', () => {
    const outcome = new StepWarnings().open('scope').add('x'.repeat(WARNING_MAX_LENGTH + 50));
    expect(outcome.kept && outcome.message.length).toBe(WARNING_MAX_LENGTH);
    expect(outcome.kept && outcome.message.endsWith('…')).toBe(true);
    const exact = new StepWarnings().open('scope').add('y'.repeat(WARNING_MAX_LENGTH));
    expect(exact).toEqual({ kept: true, message: 'y'.repeat(WARNING_MAX_LENGTH) });
  });

  it('keeps at most 10 warnings per node', () => {
    const collector = new StepWarnings().open('build/01-a/implement');
    for (let i = 0; i < WARNINGS_PER_NODE; i++) {
      expect(collector.add(`w${i}`).kept).toBe(true);
    }
    expect(collector.add('one more')).toEqual({ kept: false, reason: 'this step already has 10 warnings, the most it keeps' });
    expect(collector.list()).toHaveLength(WARNINGS_PER_NODE);
  });

  it('drops every text once closed, keeping what it had', () => {
    const collector = new StepWarnings().open('scope');
    collector.add('before');
    collector.close();
    expect(collector.add('after')).toEqual({ kept: false, reason: 'the step has finished' });
    expect(collector.list()).toEqual(['before']);
  });

  it('gives each execution a fresh collector, and builds the run entry', () => {
    const warnings = new StepWarnings();
    warnings.open('scope').add('old');
    expect(warnings.open('scope').list()).toEqual([]);
    expect(warnings.runEntry('scope', 'old')).toEqual({ path: 'scope', message: 'old' });
  });
});
