import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReviewFix } from '../../contract/ui-api-contract.js';
import { PIPELINE_YAML, pipelineFixture } from './pipeline-fixture.test-support.js';
import type { PipelineFixture } from './pipeline-fixture.test-support.js';
import { RunPipelines } from './run-pipeline.js';
import type { RunPipeline } from './run-pipeline.js';
import { SuggestedPipelines, suggestedPipelineDir } from './suggested-pipeline.js';

const IMPLEMENT = { target: 'context/implement.md', step: 'implement', diff: '--- a/context/implement.md\n+++ b/context/implement.md\n@@ -1,2 +1,3 @@\n Implement the slice.\n Write tests.\n+Run the linter before you finish.\n' };
const TEST_STEP = {
  target: 'pipeline.yaml',
  step: 'test',
  diff: '--- a/pipeline.yaml\n+++ b/pipeline.yaml\n@@ -36,3 +36,3 @@\n     kind: command\n     cwd: app\n-    run: npm test\n+    run: npm test && npm run lint\n',
};

function created(target: string, line: string): typeof IMPLEMENT {
  return { target, step: 'implement', diff: `--- /dev/null\n+++ b/${target}\n@@ -0,0 +1,1 @@\n+${line}\n` };
}

function fix(id: string, pipeline: typeof IMPLEMENT): ReviewFix {
  return { id, pr: 'backend', repo: 'backend', kind: 'pipeline', pipeline, problem: `problem ${id}`, fix: 'change', priority: 'must', steps: [], createdAt: '', updatedAt: '' };
}

describe('SuggestedPipelines', () => {
  let fixture: PipelineFixture;
  let run: RunPipeline;
  let suggested: SuggestedPipelines;

  beforeEach(async () => {
    fixture = await pipelineFixture();
    const loaded = await new RunPipelines(fixture.runEngine).load('r');
    if (loaded === undefined) {
      throw new Error('no run pipeline');
    }
    run = loaded;
    suggested = new SuggestedPipelines(fixture.engine, fixture.projectDir);
  });

  afterEach(() => fixture.remove());

  it('checks a change against the snapshot: it applies, the pipeline stays valid and has the step', async () => {
    await expect(suggested.check(run, IMPLEMENT)).resolves.toBeUndefined();
    await expect(suggested.check(run, TEST_STEP)).resolves.toBeUndefined();
    await expect(suggested.check(run, { ...IMPLEMENT, diff: IMPLEMENT.diff.replace(' Write tests.', ' Write docs.') })).rejects.toThrow(/does not apply to the run's pipeline/);
    await expect(suggested.check(run, { ...IMPLEMENT, step: 'deploy' })).rejects.toThrow(/no step `deploy`/);
    await expect(suggested.check(run, { ...IMPLEMENT, target: 'context/other.md', diff: IMPLEMENT.diff.replace(/implement\.md/g, 'other.md') })).rejects.toThrow(/not part of the run's pipeline/);
    expect(await readFile(join(fixture.snapshotDir, 'context/implement.md'), 'utf8')).toBe('Implement the slice.\nWrite tests.\n');
  });

  it('refuses a change that breaks the pipeline, with the validator\'s reason', async () => {
    const broken = { target: 'pipeline.yaml', step: 'test', diff: '--- a/pipeline.yaml\n+++ b/pipeline.yaml\n@@ -14,1 +14,1 @@\n-      - { name: plan, file: plan.md, type: md }\n+      - { name: plan, file: plan.md, type: nonsense }\n' };
    await expect(suggested.check(run, broken)).rejects.toThrow(/the pipeline would not be valid: .*pipeline\.yaml/);
  });

  it('builds the suggested pipeline folder with every fix applied, its diff and the steps, and the engine loads it', async () => {
    const built = await suggested.build(run, [fix('f1', IMPLEMENT), fix('f2', TEST_STEP)]);
    expect(built).toMatchObject({ dir: suggestedPipelineDir('r'), fixes: 2, steps: ['build', 'test'] });
    expect(built.error).toBeUndefined();
    expect(built.diff).toContain('+++ b/context/implement.md');
    expect(built.diff).toContain('+    run: npm test && npm run lint');
    const dir = join(fixture.projectDir, built.dir);
    expect(await readFile(join(dir, 'context/implement.md'), 'utf8')).toContain('Run the linter');
    expect(await readFile(join(dir, 'context/rules.md'), 'utf8')).toBe('Rule one.\nRule two.\n');
    const loaded = await fixture.engine.loadPipelineFolder(built.dir);
    expect(loaded.ok).toBe(true);
  });

  it('says why when a fix no longer applies on top of the others', async () => {
    const twice = await suggested.build(run, [fix('f1', TEST_STEP), fix('f2', TEST_STEP)]);
    expect(twice.error).toMatch(/fix f2 of backend \(problem f2\) no longer applies/);
    expect(twice.diff).toBe('');
  });

  it('saves a change into the project file, and refuses when it no longer applies there', async () => {
    expect(await suggested.saveToProject(run, TEST_STEP)).toBe(join('pipelines', 'feature.yaml'));
    expect(await readFile(join(fixture.projectDir, 'pipelines/feature.yaml'), 'utf8')).toBe(PIPELINE_YAML.replace('run: npm test', 'run: npm test && npm run lint'));
    await expect(suggested.saveToProject(run, TEST_STEP)).rejects.toThrow(/does not apply to pipelines\/feature\.yaml as it is now/);
    expect(await suggested.saveToProject(run, IMPLEMENT)).toBe(join('context', 'implement.md'));
  });
  it('refuses a new file in a dot-folder, such as .git/config, when proposed, built and saved', async () => {
    const config = join(fixture.projectDir, '.git', 'config');
    await mkdir(dirname(config), { recursive: true });
    await writeFile(config, '[core]\n\tbare = false\n');
    const evil = created('.git/config', '[core] fsmonitor = touch /tmp/pwned');
    await expect(suggested.check(run, evil)).rejects.toThrow(/dot-folder/);
    expect((await suggested.build(run, [fix('f1', evil)])).error).toMatch(/dot-folder/);
    await expect(suggested.saveToProject(run, evil)).rejects.toThrow(/dot-folder/);
    await expect(suggested.check(run, created('context/.hidden.md', 'x'))).rejects.toThrow(/dot-folder/);
    expect(await readFile(config, 'utf8')).toBe('[core]\n\tbare = false\n');
  });

  it('makes a new file only under a folder the pipeline uses, never outside the project or over a file that exists', async () => {
    await expect(suggested.check(run, created('context/new.md', 'A new rule.'))).resolves.toBeUndefined();
    await expect(suggested.check(run, created('src/new.md', 'x'))).rejects.toThrow(/not part of the run's pipeline.*context\//);
    await expect(suggested.check(run, created('../outside.md', 'x'))).rejects.toThrow(/not a path inside the project/);
    await expect(suggested.check(run, created('context/rules.md', 'Rule zero.'))).rejects.toThrow(/already exists/);
    const twice = await suggested.build(run, [fix('f1', created('context/new.md', 'One.')), fix('f2', created('context/new.md', 'Two.'))]);
    expect(twice.error).toMatch(/fix f2 .*already exists/);
    await writeFile(join(fixture.projectDir, 'context', 'new.md'), 'Mine.\n');
    await expect(suggested.saveToProject(run, created('context/new.md', 'A new rule.'))).rejects.toThrow(/already exists/);
    expect(await readFile(join(fixture.projectDir, 'context', 'new.md'), 'utf8')).toBe('Mine.\n');
  });

  it('does not save through a symlink that leads out of the project', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'limnos-outside-'));
    try {
      await symlink(outside, join(fixture.projectDir, 'context', 'linked'));
      await expect(suggested.saveToProject(run, created('context/linked/x.md', 'x'))).rejects.toThrow(/not inside the project/);
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rebuilds the folder only when the fixes change, one build at a time, leaving no staging folder', async () => {
    const dir = join(fixture.projectDir, suggestedPipelineDir('r'));
    await suggested.build(run, [fix('f1', IMPLEMENT)]);
    await writeFile(join(dir, 'marker'), 'kept');
    await suggested.build(run, [fix('f1', IMPLEMENT)]);
    expect(await readFile(join(dir, 'marker'), 'utf8')).toBe('kept');
    const [a, b] = await Promise.all([suggested.build(run, [fix('f1', IMPLEMENT), fix('f2', TEST_STEP)]), suggested.build(run, [fix('f1', IMPLEMENT), fix('f2', TEST_STEP)])]);
    expect(a.error).toBeUndefined();
    expect(b).toEqual(a);
    expect(await readdir(dir)).not.toContain('marker');
    expect(await readFile(join(dir, 'context/implement.md'), 'utf8')).toBe('Implement the slice.\nWrite tests.\nRun the linter before you finish.\n');
    expect((await readdir(dirname(dir))).filter(name => name.startsWith('suggested-pipeline'))).toEqual(['suggested-pipeline']);
  });
});
