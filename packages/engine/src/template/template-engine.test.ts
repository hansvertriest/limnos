import { describe, expect, it } from 'vitest';
import type { ExecutionScope } from '../execution/execution-scope.js';
import { shellQuote, TemplateEngine, TemplateRenderError } from './template-engine.js';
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

describe('template engine render', () => {
  const scope: ExecutionScope = {
    runId: 'r1',
    nodeRepos: [],
    workspace: '/runs/r1/workspace',
    repos: { backend: { name: 'backend', path: '/src/api', base: 'main', baseSha: 'abc', worktree: '/runs/r1/workspace/backend', branch: 'limnos/r1/run' } },
    inputs: { scope: { type: 'file', source: '/doc.md', path: '/runs/r1/inputs/scope.md' }, note: { type: 'text', value: 'hi' } },
    outputs: { plan: { plan: '/runs/r1/steps/plan/out/plan.md' }, build: { summary: ['/a.md', '/b.md'] } },
    outputDir: '/runs/r1/steps/x/out',
  };

  it('maps every variable to its value in the scope', () => {
    const text = '{{inputs.scope}}|{{ inputs.note }}|{{inputs.absent}}|{{steps.plan.outputs.plan}}|{{steps.build.outputs.summary}}|{{run.id}}|{{repos.backend.path}}|{{repos.backend.baseRef}}|{{workspace}}|{{outputDir}}';
    expect(engine.render(text, scope)).toBe('/runs/r1/inputs/scope.md|hi||/runs/r1/steps/plan/out/plan.md|/a.md /b.md|r1|/runs/r1/workspace/backend|abc|/runs/r1/workspace|/runs/r1/steps/x/out');
  });

  it('renders slice fields inside a stack', () => {
    const inStack: ExecutionScope = {
      ...scope,
      slice: { slice: { id: 'auth-api', title: 'Auth', description: '' }, position: { index: 2, total: 3, id: 'auth-api' }, slices: [], branch: 'limnos/r1/02-auth-api', slicesFile: '/s.json', previous: [] },
    };
    expect(engine.render('{{slice.index}} {{slice.title}} {{slice.repos}} {{slice.branch}}', inStack)).toBe('2 Auth backend limnos/r1/02-auth-api');
  });

  it('throws for what validation should have caught', () => {
    expect(() => engine.render('{{steps.nope.outputs.x}}', scope)).toThrow(TemplateRenderError);
    expect(() => engine.render('{{slice.id}}', scope)).toThrow(TemplateRenderError);
    expect(() => engine.render('{{oops', scope)).toThrow(TemplateRenderError);
  });
});

describe('template engine renderCommand', () => {
  const scope: ExecutionScope = {
    runId: 'r1',
    nodeRepos: [],
    workspace: '/runs/my runs/r1/workspace',
    repos: {},
    inputs: { note: { type: 'text', value: "it's $HOME; echo injected" }, empty: { type: 'text', value: '' } },
    outputs: { build: { summary: ['/a b.md', '/c.md'] } },
    outputDir: '/runs/r1/steps/x/out',
  };

  it('shell-quotes every inserted value and leaves the command text alone', () => {
    const command = engine.renderCommand('echo {{inputs.note}} > {{workspace}}/note.txt && ls {{outputDir}} "$PWD"', scope);
    expect(command).toBe("echo 'it'\\''s $HOME; echo injected' > '/runs/my runs/r1/workspace'/note.txt && ls /runs/r1/steps/x/out \"$PWD\"");
  });

  it('quotes each path of a list as its own word and renders empty values as an empty word', () => {
    expect(engine.renderCommand('cat {{steps.build.outputs.summary}} {{inputs.empty}}', scope)).toBe("cat '/a b.md' /c.md ''");
  });

  it('keeps a quoted value one word in a real shell', async () => {
    const { execFileSync } = await import('node:child_process');
    const command = engine.renderCommand('printf "[%s]" {{inputs.note}} {{steps.build.outputs.summary}}', scope);
    expect(execFileSync('sh', ['-c', command], { encoding: 'utf8' })).toBe("[it's $HOME; echo injected][/a b.md][/c.md]");
  });

  it('leaves plain words unquoted', () => {
    expect(shellQuote('limnos/r1/02-auth-api')).toBe('limnos/r1/02-auth-api');
    expect(shellQuote('a b')).toBe("'a b'");
  });
});

describe('output references', () => {
  it('names each well-formed output variable, in text order, and nothing else', () => {
    expect(engine.outputReferences('a {{steps.scope.outputs.plan}} {{ inputs.x }} {{steps.b.outputs.summary}} {{steps.c.out.x}} {{steps.d.outputs}}'))
      .toEqual([{ step: 'scope', output: 'plan' }, { step: 'b', output: 'summary' }]);
  });
});
