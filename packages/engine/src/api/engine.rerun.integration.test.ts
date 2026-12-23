// Reruns `stack-demo` from a point on two throwaway git repos (never a real user repo). The slicer
// is an agent step faked by a test executor; it reads a `file:` context so edits can be detected.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineEvent } from '../events/engine-event.js';
import type { StepExecutor } from '../execution/step-executor.js';
import type { Run } from '../run/run.js';
import type { RerunRequest } from '../run/run-request.js';
import { git, tempRoot } from '../testing/temp-repos.js';
import type { TempRoot } from '../testing/temp-repos.js';
import { createEngine } from './engine.js';
import type { Engine, StartResult } from './engine.js';

const fixtures = fileURLToPath(new URL('../../fixtures/project', import.meta.url));

const SLICES = [
  { id: 'model', title: 'Model', description: 'The data model.', repos: ['a'] },
  { id: 'api', title: 'API', description: 'Both repos.', dependsOn: ['model'] },
  { id: 'ui', title: 'UI', description: 'Only b.', repos: ['b'] },
];

let root: TempRoot;
let project: string;
let a: string;
let b: string;
let sliced: number;
let engine: Engine;

beforeEach(async () => {
  root = await tempRoot('limnos-rerun-');
  a = await root.repo('a');
  b = await root.repo('b');
  project = join(root.dir, 'project');
  await mkdir(join(project, 'pipelines'), { recursive: true });
  await mkdir(join(project, 'context'), { recursive: true });
  const yaml = await readFile(join(fixtures, 'pipelines/stack-demo.yaml'), 'utf8');
  await writeFile(join(project, 'pipelines/stack-demo.yaml'), yaml.replace('    git: { commit: none }\n    outputs:\n      - { name: slices', '    git: { commit: none }\n    context:\n      - file: context/notes.md\n    outputs:\n      - { name: slices'));
  await writeFile(join(project, 'context/notes.md'), 'Slice small.\n');
  sliced = 0;
  const slicer: StepExecutor = {
    async execute(invocation) {
      sliced++;
      await writeFile(join(invocation.outputDir, 'slices.json'), JSON.stringify({ slices: SLICES }));
      return { ok: true, finalMessage: 'sliced', durationMs: 1, costUsd: 0.25 };
    },
  };
  engine = createEngine({ projectRoot: project, runsDir: join(root.dir, 'runs'), overrides: { executors: { agent: slicer } } });
});

afterEach(async () => {
  await root.remove();
});

async function finish(result: StartResult): Promise<{ run: Run; events: EngineEvent[] }> {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  const events: EngineEvent[] = [];
  result.handle.subscribe(event => events.push(event));
  return { run: await result.handle.done, events };
}

async function parentRun(): Promise<Run> {
  const { run } = await finish(await engine.startRun({ pipeline: 'pipelines/stack-demo.yaml', repos: { a, b } }));
  expect(run.status).toBe('succeeded');
  return run;
}

function rerun(parent: string, from: RerunRequest['from'], extra: Partial<RerunRequest> = {}) {
  return engine.rerun({ parent, from, ...extra }).then(finish);
}

const sha = (repo: string, run: string, key: string) => git(repo, 'rev-parse', `limnos/${run}/${key}`);
const branches = (repo: string, run: string) => git(repo, 'for-each-ref', '--format=%(refname:short) %(objectname)', `refs/heads/limnos/${run}/`);

async function statuses(runId: string): Promise<string[]> {
  return (await engine.getRun(runId))?.steps.map(s => `${s.path} ${s.status}`) ?? [];
}

/** Every file of a run folder (outside its workspace) with a hash of its content. */
async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries.filter(e => e.isFile())) {
    const path = join(entry.parentPath, entry.name);
    const rel = relative(dir, path);
    if (!rel.startsWith('workspace')) {
      out.push(`${rel} ${createHash('sha256').update(await readFile(path)).digest('hex')}`);
    }
  }
  return out.sort();
}

describe('rerun from a point', () => {
  it('--from build:02 reuses slice 01 at the same SHA under the new id, rebuilds 02+ on top and runs the steps after', async () => {
    const parent = await parentRun();
    const { run, events } = await rerun(parent.id, { step: 'build', slice: { index: 2 } });
    expect(run).toMatchObject({ status: 'succeeded', parent: parent.id, from: 'build:02', warnings: [] });
    expect(run.id).not.toBe(parent.id);
    expect(sliced).toBe(1);
    // A reused node costs this run nothing.
    expect(run.costUsd).toBe(0);

    expect(await statuses(run.id)).toEqual([
      'prepare reused', 'slice reused', 'build succeeded',
      'build/01-model/implement reused', 'build/01-model/check reused',
      'build/02-api/implement succeeded', 'build/02-api/check succeeded',
      'build/03-ui/implement succeeded', 'build/03-ui/check succeeded',
      'report succeeded',
    ]);
    // Branches before the point: recreated under the new id at the same commits.
    expect(sha(a, run.id, 'run')).toBe(sha(a, parent.id, 'run'));
    expect(sha(b, run.id, 'run')).toBe(sha(b, parent.id, 'run'));
    expect(sha(a, run.id, '01-model')).toBe(sha(a, parent.id, '01-model'));
    // From the point on: rebuilt, on top of slice 01 in a and of the run branch in b.
    expect(sha(a, run.id, '02-api')).not.toBe(sha(a, parent.id, '02-api'));
    expect(git(a, 'rev-parse', `limnos/${run.id}/02-api^`)).toBe(sha(a, parent.id, '01-model'));
    expect(git(b, 'rev-parse', `limnos/${run.id}/02-api^`)).toBe(sha(b, parent.id, 'run'));
    expect(git(b, 'rev-parse', `limnos/${run.id}/03-ui^`)).toBe(sha(b, run.id, '02-api'));
    expect((await engine.getRefs(run.id, 'a'))?.slices['01-model']).toEqual({ branch: `limnos/${run.id}/01-model`, sha: sha(a, parent.id, '01-model') });

    // The reused slice keeps its output byte for byte; the rebuilt ones name the new branches.
    expect(await engine.readOutput(run.id, { step: 'report' }, 'notes')).toBe(
      `1 limnos/${parent.id}/01-model\n2 limnos/${run.id}/02-api\n3 limnos/${run.id}/03-ui\n`,
    );
    const reused = events.filter(e => e.type === 'StepReused').map(e => e.type === 'StepReused' && `${e.path} ${e.from}`);
    expect(reused).toEqual(['prepare', 'slice', 'build/01-model/implement', 'build/01-model/check'].map(p => `${p} ${parent.id}`));
    expect(events[0]).toMatchObject({ type: 'RunStarted', parent: parent.id, from: 'build:02' });
    expect(events.filter(e => e.type === 'SliceStarted').map(e => e.type === 'SliceStarted' && e.path)).toEqual(['build/02-api', 'build/03-ui']);
    expect((await engine.listRuns()).find(summary => summary.id === run.id)).toMatchObject({ parent: parent.id });
  });

  it('--from the first step after the stack reuses the whole stack and runs on the top of each stack', async () => {
    const parent = await parentRun();
    const { run } = await rerun(parent.id, { step: 'report' });
    expect(run.status).toBe('succeeded');
    expect((await statuses(run.id)).filter(s => !s.endsWith('reused'))).toEqual(['report succeeded']);
    for (const key of ['run', '01-model', '02-api']) {
      expect(sha(a, run.id, key)).toBe(sha(a, parent.id, key));
    }
    expect(branches(b, run.id).split('\n').map(line => line.split(' ')[1])).toEqual(branches(b, parent.id).split('\n').map(line => line.split(' ')[1]));
    const ws = (repo: string) => join(root.dir, 'runs', run.id, 'workspace', repo);
    expect(git(ws('a'), 'branch', '--show-current')).toBe(`limnos/${run.id}/02-api`);
    expect(git(ws('b'), 'branch', '--show-current')).toBe(`limnos/${run.id}/03-ui`);
    expect(await engine.readOutput(run.id, { step: 'report' }, 'tree')).toBe((await engine.readOutput(parent.id, { step: 'report' }, 'tree'))?.split(parent.id).join(run.id));
    // `{{steps.build.outputs.note}}` is still every slice's note, from the reused slices.
    expect(await engine.readOutput(run.id, { step: 'report' }, 'notes')).toBe(await engine.readOutput(parent.id, { step: 'report' }, 'notes'));
  });

  it('warns, and names the changed component, after a context file before the point was edited', async () => {
    const parent = await parentRun();
    await writeFile(join(project, 'context/notes.md'), 'Slice smaller.\n');
    const { run, events } = await rerun(parent.id, { step: 'build' });
    expect(run.status).toBe('succeeded');
    const warnings = events.filter(e => e.type === 'Warning');
    expect(warnings).toEqual([expect.objectContaining({ path: 'slice', changed: ['context'] })]);
    expect(run.warnings).toEqual([`reused step \`slice\` changed since run ${parent.id}: context`]);
    expect((await engine.getRun(run.id))?.run.warnings).toEqual(run.warnings);
    // The edited file is in the new snapshot; the reused slice list is not remade.
    expect(await readFile(join(root.dir, 'runs', run.id, 'pipeline/context/notes.md'), 'utf8')).toBe('Slice smaller.\n');
    expect(sliced).toBe(1);
  });

  it('adopts commits a step made itself: the next slice stacks on them and a rerun restores them', async () => {
    const path = join(project, 'pipelines/stack-demo.yaml');
    const yaml = await readFile(path, 'utf8');
    const selfCommit = '\n          && for repo in $(echo {{slice.repos}} | tr \',\' \' \'); do git -C "$repo" add -A && git -C "$repo" -c user.name=t -c user.email=t@t commit -qm "self {{slice.id}}"; done';
    await writeFile(path, yaml.replace('> {{outputDir}}/note.txt', `> {{outputDir}}/note.txt${selfCommit}`));
    const parent = await parentRun();
    // The step committed everything itself, so the engine adopted its commit instead of making one.
    expect(git(a, 'log', '-1', '--format=%s', `limnos/${parent.id}/01-model`)).toBe('self model');
    expect(git(a, 'rev-parse', `limnos/${parent.id}/02-api^`)).toBe(sha(a, parent.id, '01-model'));
    expect((await engine.getRefs(parent.id, 'a'))?.slices['01-model']?.sha).toBe(sha(a, parent.id, '01-model'));
    const implement = (await engine.getRun(parent.id))?.steps.find(s => s.path === 'build/01-model/implement');
    expect(implement?.commits).toEqual({ a: sha(a, parent.id, '01-model') });

    const { run } = await rerun(parent.id, { step: 'build', slice: { index: 2 } });
    expect(run.status).toBe('succeeded');
    expect(sha(a, run.id, '01-model')).toBe(sha(a, parent.id, '01-model'));
    expect(git(a, 'rev-parse', `limnos/${run.id}/02-api^`)).toBe(sha(a, parent.id, '01-model'));
  });

  it('--snapshot ignores the edit and reruns with the parent\'s files', async () => {
    const parent = await parentRun();
    await writeFile(join(project, 'context/notes.md'), 'Slice smaller.\n');
    const { run, events } = await rerun(parent.id, { step: 'build' }, { snapshot: true });
    expect(run.status).toBe('succeeded');
    expect(events.filter(e => e.type === 'Warning')).toEqual([]);
    expect(run.warnings).toEqual([]);
    expect(run.pipelineFile).toBe(parent.pipelineFile);
    expect(await readFile(join(root.dir, 'runs', run.id, 'pipeline/context/notes.md'), 'utf8')).toBe('Slice small.\n');
  });

  it('never changes the parent run: its files and its branches', async () => {
    const parent = await parentRun();
    const dir = join(root.dir, 'runs', parent.id);
    const before = { files: await files(dir), a: branches(a, parent.id), b: branches(b, parent.id) };
    await rerun(parent.id, { step: 'build', slice: { index: 2 } });
    await rerun(parent.id, { step: 'slice' });
    expect({ files: await files(dir), a: branches(a, parent.id), b: branches(b, parent.id) }).toEqual(before);
    expect(git(a, 'branch', '--show-current')).toBe('main');
  });

  it('reruns a rerun: reused nodes point at the run that executed them, at the same SHAs', async () => {
    const parent = await parentRun();
    const { run: first } = await rerun(parent.id, { step: 'build', slice: { index: 2 } });
    const { run: second } = await rerun(first.id, { step: 'build', slice: { id: 'ui' } });
    expect(second).toMatchObject({ status: 'succeeded', parent: first.id, from: 'build:ui' });
    expect(await statuses(second.id)).toEqual([
      'prepare reused', 'slice reused', 'build succeeded',
      'build/01-model/implement reused', 'build/01-model/check reused',
      'build/02-api/implement reused', 'build/02-api/check reused',
      'build/03-ui/implement succeeded', 'build/03-ui/check succeeded',
      'report succeeded',
    ]);
    expect((await engine.getStep(second.id, { step: 'build', slice: { index: 1 }, subStep: 'implement' }))?.reusedFrom).toBe(parent.id);
    expect((await engine.getStep(second.id, { step: 'build', slice: { index: 2 }, subStep: 'implement' }))?.reusedFrom).toBe(first.id);
    expect(sha(a, second.id, '01-model')).toBe(sha(a, parent.id, '01-model'));
    expect(sha(a, second.id, '02-api')).toBe(sha(a, first.id, '02-api'));
    expect(sha(b, second.id, '02-api')).toBe(sha(b, first.id, '02-api'));
    expect(git(b, 'rev-parse', `limnos/${second.id}/03-ui^`)).toBe(sha(b, first.id, '02-api'));
  });

  it('refuses a bad request before creating a run', async () => {
    const parent = await parentRun();
    const result = await engine.rerun({ parent: parent.id, from: { step: 'build', slice: { index: 9 } } });
    expect(result.ok ? [] : result.errors.map(e => e.code)).toEqual(['unknown-slice']);
    expect((await engine.listRuns()).map(r => r.id)).toEqual([parent.id]);
  });
});
