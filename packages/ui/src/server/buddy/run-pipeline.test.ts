import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prReview } from '../../browser/state/review-fixtures.test-support.js';
import { BuddyPrompts, PrDigest } from './buddy-prompts.js';
import { checkReadInside } from './checkout-read-guard.js';
import { pipelineFixture } from './pipeline-fixture.test-support.js';
import type { PipelineFixture } from './pipeline-fixture.test-support.js';
import { RunPipelines, trimTranscript } from './run-pipeline.js';

let fixture: PipelineFixture;

beforeEach(async () => {
  fixture = await pipelineFixture({
    'plan': [{ type: 'message', role: 'assistant', text: 'Reading the scope.' }, { type: 'message', role: 'tool', text: 'Read scope.md' }],
    'build:2/implement': [{ type: 'message', role: 'assistant', text: 'Wrote the API.' }],
  });
});

afterEach(async () => {
  await fixture.remove();
});

describe('RunPipelines', () => {
  it('loads the snapshot, its files, the inputs and the nodes through the engine API', async () => {
    const run = await new RunPipelines(fixture.runEngine).load('r');
    expect(run).toBeDefined();
    expect(run?.snapshotDir).toBe(fixture.snapshotDir);
    expect(run?.pipelineFile).toBe(join(fixture.snapshotDir, 'pipeline.yaml'));
    expect(run?.yaml).toContain('name: feature');
    expect(run?.referencedFiles.map(f => f.path).sort()).toEqual(['context/implement.md', 'context/plan.md', 'context/rules.md']);
    expect(run?.inputs).toEqual([{ name: 'scope', type: 'file', path: join(fixture.runDir, 'inputs', 'scope.md'), source: 'docs/scope.md' }]);
    expect(run?.nodes.map(n => n.path)).toEqual(['plan', 'slicer', 'build', 'build/01-model/implement', 'build/02-api/implement', 'test']);
    expect(await new RunPipelines(fixture.runEngine).load('nope')).toBeUndefined();
  });

  it('reads the snapshot, the inputs and the output folders, and still refuses the rest of the run folder', async () => {
    const pipelines = new RunPipelines(fixture.runEngine);
    const run = await pipelines.load('r');
    if (run === undefined) {
      throw new Error('no run');
    }
    const roots = pipelines.readRoots(run);
    expect(roots).toEqual([fixture.snapshotDir, join(fixture.runDir, 'inputs', 'scope.md'), join(fixture.runDir, 'steps', 'plan', 'output')]);
    const read = async (path: string) => (await checkReadInside(fixture.projectDir, 'Read', { file_path: path }, roots)).allow;
    expect(await read(join(fixture.snapshotDir, 'context', 'rules.md'))).toBe(true);
    expect(await read(join(fixture.runDir, 'inputs', 'scope.md'))).toBe(true);
    expect(await read(join(fixture.runDir, 'steps', 'plan', 'output', 'plan.md'))).toBe(true);
    expect(await read(join(fixture.runDir, 'run.json'))).toBe(false);
    expect(await read(join(fixture.runDir, 'workspace', 'app', 'x.ts'))).toBe(false);
    expect(await read(join(fixture.dir, 'runs', 'other', 'pipeline', 'pipeline.yaml'))).toBe(false);
  });

  it('gives a step\'s transcript by its user or storage address, trimmed', async () => {
    const pipelines = new RunPipelines(fixture.runEngine);
    expect(await pipelines.transcript('r', 'plan')).toBe('[assistant] Reading the scope.\n[tool] Read scope.md');
    expect(await pipelines.transcript('r', 'build:2/implement')).toBe('[assistant] Wrote the API.');
    expect(await pipelines.transcript('r', 'build/02-api/implement')).toBe('[assistant] Wrote the API.');
    expect(await pipelines.transcript('r', 'slicer')).toBe('run r has no node slicer.');
    expect(await pipelines.transcript('r', 'Not A Step')).toMatch(/is not a step/);
  });

  it('trims a long transcript to its last entries and cuts long ones', () => {
    const entries = Array.from({ length: 40 }, (_, i) => ({ type: 'message' as const, role: 'assistant' as const, text: `${i} ${'x'.repeat(1000)}` }));
    const text = trimTranscript(entries);
    expect(text.length).toBeLessThan(13_000);
    expect(text).toMatch(/^\(the first \d+ of 40 entries are left out\)/);
    expect(text).toContain('[assistant] 39 ');
    expect(text).toContain('…(cut)');
  });
});

describe('BuddyPrompts.pipelineDigest', () => {
  it('lists the snapshot, the inputs and every step in order with its prompt, context, outputs, status and commits in the PR', async () => {
    const run = await new RunPipelines(fixture.runEngine).load('r');
    if (run === undefined) {
      throw new Error('no run');
    }
    const review = { ...prReview(), steps: [
      { path: 'plan', label: 'plan', kind: 'agent' as const, status: 'succeeded' as const, commits: ['a'] },
      { path: 'build/01-model/implement', label: 'build:01/implement', kind: 'agent' as const, status: 'succeeded' as const, commits: ['b', 'c'] },
      { path: 'build/02-api/implement', label: 'build:02/implement', kind: 'agent' as const, status: 'succeeded' as const, commits: ['d'] },
    ] };
    const digest = new BuddyPrompts().pipelineDigest(run, review);
    expect(digest).toContain('## The pipeline: feature (Scope, build per slice, then test.)');
    expect(digest).toContain(`snapshot in ${fixture.snapshotDir}: its YAML is ${join(fixture.snapshotDir, 'pipeline.yaml')}`);
    expect(digest).toContain(`- scope (file from docs/scope.md): ${join(fixture.runDir, 'inputs', 'scope.md')}`);
    expect(digest).toContain('- app (repo, base main)');
    expect(digest).toContain('1. plan (agent): succeeded, 1 commit(s) in this PR');
    expect(digest).toContain('   instructions: context/plan.md');
    expect(digest).toContain('   prompt: Plan the work from the scope.');
    expect(digest).toContain('   context: input scope');
    expect(digest).toContain(`     plan: plan → ${join(fixture.runDir, 'steps', 'plan', 'output', 'plan.md')}`);
    expect(digest).toContain('3. build (stack over the slices of slicer.slices): succeeded, 0 commit(s) in this PR');
    expect(digest).toContain('   - implement (agent): 2 succeeded, 3 commit(s) in this PR');
    expect(digest).toContain('context: current slice; file context/rules.md');
    expect(digest).toContain('4. test (command): failed, 0 commit(s) in this PR');
    expect(digest).toContain('run (in app): npm test');
    expect(digest).toContain('step_transcript');
    // The order is the pipeline's.
    expect(digest.indexOf('1. plan')).toBeLessThan(digest.indexOf('2. slicer'));
    expect(digest.indexOf('2. slicer')).toBeLessThan(digest.indexOf('3. build'));
  });

  it('goes in the greeting with a line on the pipeline asked for, and in a first message', async () => {
    const run = await new RunPipelines(fixture.runEngine).load('r');
    const prompts = new BuddyPrompts();
    const greeting = prompts.greeting(new PrDigest(prReview()), '', run);
    expect(greeting).toContain('## The pipeline: feature');
    expect(greeting).toContain('one line on the pipeline');
    expect(prompts.greeting(new PrDigest(prReview()))).not.toContain('## The pipeline');
    const message = { digest: new PrDigest(prReview()), text: 'hi', context: undefined, notes: [], fixes: [], done: false, ...run !== undefined ? { run } : {} };
    expect(prompts.message({ ...message, first: true })).toContain('## The pipeline: feature');
    expect(prompts.message({ ...message, first: false })).not.toContain('## The pipeline');
  });
});
