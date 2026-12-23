import { describe, expect, it } from 'vitest';
import { TemplateEngine } from './template-engine.js';
import type { TemplatePosition } from './template-engine.js';

const engine = new TemplateEngine();
const position: TemplatePosition = {
  inputs: new Set(['scope']),
  repos: new Set(['backend']),
  steps: new Map([['plan', new Set(['summary', 'plan'])]]),
  inStack: false,
};

function problems(text: string, at: TemplatePosition = position): string[] {
  return engine.check(text, at, 'steps[1].prompt').map(e => e.code);
}

describe('template engine', () => {
  it('accepts every variable of the namespace', () => {
    const text = '{{inputs.scope}} {{ steps.plan.outputs.plan }} {{run.id}} {{repos.backend.path}} {{repos.backend.baseRef}} {{workspace}} {{outputDir}}';
    expect(problems(text)).toEqual([]);
  });

  it('only knows slice.* inside a stack', () => {
    expect(problems('{{slice.id}}')).toEqual(['unknown-template-variable']);
    expect(problems('{{slice.id}} {{slice.title}} {{slice.index}} {{slice.branch}} {{slice.repos}}', { ...position, inStack: true })).toEqual([]);
    expect(problems('{{slice.description}}', { ...position, inStack: true })).toEqual(['unknown-template-variable']);
  });

  it('rejects unknown inputs, steps, outputs and repos', () => {
    expect(problems('{{inputs.nope}} {{steps.later.outputs.x}} {{steps.plan.outputs.nope}} {{repos.web.path}} {{repos.backend.url}} {{foo}}'))
      .toEqual(Array(6).fill('unknown-template-variable'));
  });

  it('points a repo used as an input at repos.*', () => {
    const [error] = engine.check('{{inputs.backend}}', position, 'p');
    expect(error?.message).toContain('repos.backend.path');
  });

  it('reports unbalanced braces', () => {
    expect(problems('{{inputs.scope')).toEqual(['template-syntax']);
    expect(problems('done }}')).toEqual(['template-syntax']);
  });

  it('parses variables with their offsets', () => {
    expect(engine.parse('a {{ x }} b {{y.z}}').variables).toEqual([{ expression: 'x', offset: 2 }, { expression: 'y.z', offset: 12 }]);
  });
});
