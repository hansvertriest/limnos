import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createEngine } from '../api/engine.js';

const projectRoot = fileURLToPath(new URL('../../fixtures/project', import.meta.url));
const engine = createEngine({ projectRoot, runsDir: 'runs' });

describe('pipeline loader (through the engine facade)', () => {
  it('loads the sample pipeline with its referenced files, frozen', async () => {
    const result = await engine.loadPipeline('pipelines/feature-from-scope.yaml');
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors, null, 2));
    }
    expect(result.pipeline.name).toBe('feature-from-scope');
    expect(result.pipeline.sourceFile).toBe(`${projectRoot}/pipelines/feature-from-scope.yaml`);
    expect(result.pipeline.referencedFiles).toEqual(['context/repos/backend/AGENTS.md', 'context/scope.md', 'context/slice.md', 'context/implement.md', 'context/code-style.md', 'context/report.md']);
    expect(result.pipeline.steps.map(s => s.kind)).toEqual(['agent', 'agent', 'stack', 'agent']);
    expect(Object.isFrozen(result.pipeline.steps[0])).toBe(true);
  });

  it('returns schema errors with file and source position', async () => {
    const result = await engine.loadPipeline('pipelines/invalid-schema.yaml');
    expect(result.ok).toBe(false);
    const timeout = result.ok ? undefined : result.errors.find(e => e.path === 'steps[0].timeout');
    expect(timeout).toMatchObject({ code: 'unsupported-key', file: `${projectRoot}/pipelines/invalid-schema.yaml`, line: 9 });
    expect(result.ok ? [] : result.errors.map(e => e.code)).toContain('command-context');
  });

  it('returns every reference error, not only the first', async () => {
    const result = await engine.loadPipeline('pipelines/invalid-references.yaml');
    const codes = result.ok ? [] : result.errors.map(e => e.code);
    expect(codes).toEqual(expect.arrayContaining([
      'reserved-output', 'forward-reference', 'unknown-repo', 'slice-outside-stack', 'invalid-foreach', 'file-not-found', 'unknown-template-variable',
    ]));
    expect(codes.length).toBeGreaterThanOrEqual(10);
  });

  it('reports YAML syntax errors with their line', async () => {
    const result = await engine.loadPipeline('pipelines/invalid-yaml.yaml');
    expect(result.ok ? undefined : result.errors[0]).toMatchObject({ code: 'yaml-syntax', line: 5 });
  });

  it('reports a missing pipeline file', async () => {
    const result = await engine.loadPipeline('pipelines/nope.yaml');
    expect(result.ok ? undefined : result.errors[0]?.code).toBe('file-not-found');
  });
});
