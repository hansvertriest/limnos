// The planner on a hand-made parent run of `stack-demo` (no git, no execution).
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../config/engine-config.js';
import { PipelineLoader } from '../loader/pipeline-loader.js';
import { RUN_FORMAT_VERSION } from '../run/run.js';
import type { Refs } from '../run/refs.js';
import type { Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import type { RerunRequest } from '../run/run-request.js';
import { RunStore } from '../store/run-store.js';
import { TemplateEngine } from '../template/template-engine.js';
import { PipelineValidator } from '../validator/pipeline-validator.js';
import { defaultRules } from '../validator/rules/default-rules.js';
import { RerunPlanner } from './rerun-planner.js';

const fixtures = fileURLToPath(new URL('../../fixtures/project', import.meta.url));
const PARENT = '20261223-1200-abc';
const SLICES = [
  { id: 'model', title: 'Model', description: '', repos: ['a'] },
  { id: 'api', title: 'API', description: '' },
  { id: 'ui', title: 'UI', description: '', repos: ['b'] },
];

let root: string;
let project: string;
let store: RunStore;
let planner: RerunPlanner;
let yaml: string;

function node(path: string, kind: StepRun['kind'], order: number, extra: Partial<StepRun> = {}): StepRun {
  return { path, kind, status: 'succeeded', order, outputs: {}, commits: {}, ...extra };
}

/** A finished parent run: prepare commits in a, three slices, then report. */
async function parentRun(overrides: { nodes?: (nodes: StepRun[]) => StepRun[]; slices?: unknown[]; refs?: Refs } = {}): Promise<void> {
  const run: Run = {
    formatVersion: RUN_FORMAT_VERSION, id: PARENT, pipeline: 'stack-demo', pipelineFile: join(project, 'pipelines/stack-demo.yaml'),
    inputs: {},
    repos: {
      a: { name: 'a', path: '/repos/a', base: 'main', baseSha: 'a0', worktree: '/w/a', branch: `limnos/${PARENT}/run` },
      b: { name: 'b', path: '/repos/b', base: 'main', baseSha: 'b0', worktree: '/w/b', branch: `limnos/${PARENT}/run` },
    },
    status: 'succeeded', startedAt: '2026-12-23T12:00:00Z', costUsd: 0, tokens: { input: 0, output: 0 }, warnings: [], extraContext: [],
  };
  await store.writeRun(run);
  const slices = await store.writeOutputFile(PARENT, 'slice', 'slices.json', JSON.stringify({ slices: overrides.slices ?? SLICES }));
  let nodes = [
    node('prepare', 'command', 0, { commits: { a: 'a1' } }),
    node('slice', 'agent', 1, { outputs: { slices } }),
    node('build', 'stack', 2),
    node('build/01-model/implement', 'command', 2.1, { commits: { a: 'a2' } }),
    node('build/01-model/check', 'command', 2.2),
    node('build/02-api/implement', 'command', 2.3, { commits: { a: 'a3', b: 'b1' } }),
    node('build/02-api/check', 'command', 2.4),
    node('build/03-ui/implement', 'command', 2.5, { commits: { b: 'b2' } }),
    node('build/03-ui/check', 'command', 2.6),
    node('report', 'command', 3, { commits: { a: 'a4' } }),
  ];
  nodes = overrides.nodes?.(nodes) ?? nodes;
  for (const n of nodes) {
    await store.writeStepRun(PARENT, n);
  }
  const branch = (key: string) => `limnos/${PARENT}/${key}`;
  await store.writeRefs(PARENT, overrides.refs ?? {
    a: { branch: branch('run'), sha: 'a1', slices: { '01-model': { branch: branch('01-model'), sha: 'a2' }, '02-api': { branch: branch('02-api'), sha: 'a4' } } },
    b: { branch: branch('run'), sha: 'b0', slices: { '02-api': { branch: branch('02-api'), sha: 'b1' }, '03-ui': { branch: branch('03-ui'), sha: 'b2' } } },
  });
  await mkdir(store.snapshotDir(PARENT), { recursive: true });
  await writeFile(join(store.snapshotDir(PARENT), 'pipeline.yaml'), yaml);
}

async function writePipeline(name: string, content: string): Promise<string> {
  const file = join(project, 'pipelines', name);
  await writeFile(file, content);
  return `pipelines/${name}`;
}

function plan(request: Partial<RerunRequest>) {
  return planner.plan({ parent: PARENT, from: { step: 'build' }, ...request });
}

async function codes(request: Partial<RerunRequest>): Promise<string[]> {
  const result = await plan(request);
  return result.ok ? [] : result.errors.map(e => `${e.code} ${e.path}: ${e.message}`);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'limnos-planner-'));
  project = join(root, 'project');
  await mkdir(join(project, 'pipelines'), { recursive: true });
  yaml = await readFile(join(fixtures, 'pipelines/stack-demo.yaml'), 'utf8');
  await writePipeline('stack-demo.yaml', yaml);
  store = new RunStore(join(root, 'runs'));
  const fileSystem = new NodeFileSystem();
  const loader = new PipelineLoader(fileSystem, new PipelineValidator(defaultRules(fileSystem, new TemplateEngine())), project);
  planner = new RerunPlanner(store, loader, project, fileSystem);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('RerunPlanner: the point', () => {
  it('reuses the earlier slices from build:02 and restores each repo where it stood before slice 02', async () => {
    await parentRun();
    const result = await plan({ from: { step: 'build', slice: { index: 2 } } });
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    const { plan: p } = result.value;
    expect(p.from).toBe('build:02');
    expect(p.start).toEqual({ step: 'build', slice: { index: 2, total: 3, id: 'api' } });
    expect([...p.reused.keys()]).toEqual(['prepare', 'slice', 'build/01-model/implement', 'build/01-model/check']);
    expect(p.restore).toEqual({
      a: { sha: 'a1', slices: [{ key: '01-model', path: 'build/01-model', sha: 'a2' }] },
      b: { sha: 'b0', slices: [] },
    });
    expect(p.repos.map(r => `${r.name} ${r.path} ${r.baseSha}`)).toEqual(['a /repos/a a0', 'b /repos/b b0']);
  });

  it('keeps three-digit slice keys of a list of 100 slices', async () => {
    const slices = Array.from({ length: 100 }, (_, i) => ({ id: `s${i + 1}`, title: `S${i + 1}`, description: '', repos: ['a'] }));
    const key = (i: number) => `${String(i).padStart(3, '0')}-s${i}`;
    const branch = (name: string) => `limnos/${PARENT}/${name}`;
    await parentRun({
      slices,
      nodes: nodes => [
        ...nodes.filter(n => !n.path.startsWith('build/') && n.path !== 'report'),
        ...slices.flatMap((_, i) => [
          node(`build/${key(i + 1)}/implement`, 'command', 3 + i * 0.01, { commits: { a: `a-s${i + 1}` } }),
          node(`build/${key(i + 1)}/check`, 'command', 3 + i * 0.01 + 0.005),
        ]),
      ],
      refs: {
        a: { branch: branch('run'), sha: 'a1', slices: Object.fromEntries(slices.map((_, i) => [key(i + 1), { branch: branch(key(i + 1)), sha: `a-s${i + 1}` }])) },
        b: { branch: branch('run'), sha: 'b0', slices: {} },
      },
    });
    const result = await plan({ from: { step: 'build', slice: { index: 100 } } });
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    const { plan: p } = result.value;
    expect(p.from).toBe('build:100');
    expect(p.restore['a']?.slices).toHaveLength(99);
    expect(p.restore['a']?.slices[0]).toEqual({ key: '001-s1', path: 'build/001-s1', sha: 'a-s1' });
    expect(p.restore['a']?.slices[98]).toEqual({ key: '099-s99', path: 'build/099-s99', sha: 'a-s99' });
  });

  it('resolves a slice by id as well as by index', async () => {
    await parentRun();
    const result = await plan({ from: { step: 'build', slice: { id: 'ui' } } });
    expect(result.ok && result.value.plan.start.slice).toEqual({ index: 3, total: 3, id: 'ui' });
    expect(result.ok && result.value.plan.restore['b']).toEqual({ sha: 'b0', slices: [{ key: '02-api', path: 'build/02-api', sha: 'b1' }] });
  });

  it('reuses a whole stack, and the run branch SHA is the last commit before the point', async () => {
    await parentRun();
    const result = await plan({ from: { step: 'report' } });
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    expect([...result.value.plan.reused.keys()]).toContain('build');
    expect(result.value.plan.reused.size).toBe(9);
    expect(result.value.plan.restore['a']?.slices.map(s => `${s.key} ${s.sha}`)).toEqual(['01-model a2', '02-api a3']);
    // The report's own commit (a4) is after the point.
    expect(result.value.plan.restore['a']?.sha).toBe('a1');
  });

  it('reuses only the steps before a top-level step', async () => {
    await parentRun();
    const result = await plan({ from: { step: 'slice' } });
    expect(result.ok && [...result.value.plan.reused.keys()]).toEqual(['prepare']);
    expect(result.ok && result.value.plan.restore).toEqual({ a: { sha: 'a1', slices: [] }, b: { sha: 'b0', slices: [] } });
  });

  it('uses the files on disk by default, the parent\'s snapshot with `snapshot`, or another pipeline file', async () => {
    await parentRun();
    const current = await plan({});
    expect(current.ok && current.value.pipelineRoot).toBe(project);
    expect(current.ok && current.value.pipelineFile).toBe(join(project, 'pipelines/stack-demo.yaml'));
    const snapshot = await plan({ snapshot: true });
    expect(snapshot.ok && snapshot.value.pipelineRoot).toBe(store.snapshotDir(PARENT));
    expect(snapshot.ok && snapshot.value.pipelineFile).toBe(join(project, 'pipelines/stack-demo.yaml'));
    expect(snapshot.ok && snapshot.value.plan.snapshot).toBe(true);
    const other = await writePipeline('other.yaml', yaml.replace('name: stack-demo', 'name: other'));
    const switched = await plan({ pipeline: other });
    expect(switched.ok && switched.value.pipeline.name).toBe('other');
  });

  it('carries the parent\'s inputs, with overrides', async () => {
    await parentRun();
    const run = await store.readRun(PARENT);
    await store.writeRun({ ...run!, inputs: { scope: { type: 'file', source: '/src/scope.md', path: '/runs/p/inputs/scope.md' }, note: { type: 'text', value: 'hi' } } });
    const kept = await plan({});
    expect(kept.ok && kept.value.inputs).toEqual({ scope: '/runs/p/inputs/scope.md', note: 'hi' });
    expect(kept.ok && kept.value.origins).toEqual({ scope: '/src/scope.md' });
    const overridden = await plan({ inputs: { scope: 'other.md' } });
    expect(overridden.ok && overridden.value.inputs['scope']).toBe('other.md');
    expect(overridden.ok && overridden.value.origins).toEqual({});
  });
});

describe('RerunPlanner: structural errors', () => {
  it('refuses an unknown parent', async () => {
    expect(await codes({ parent: 'nope' })).toEqual(['unknown-run parent: there is no run `nope`']);
  });

  it('refuses a point that is not a step of the new pipeline or of the parent', async () => {
    await parentRun({ nodes: nodes => nodes.filter(n => n.path !== 'report') });
    expect(await codes({ from: { step: 'deploy' } })).toEqual([
      'unknown-step from: `deploy` is not a top-level step of stack-demo',
      `unknown-step from: run ${PARENT} has no step \`deploy\``,
    ]);
    expect(await codes({ from: { step: 'report' } })).toEqual([`unknown-step from: run ${PARENT} has no step \`report\``]);
  });

  it('refuses a sub-step, a slice of a step that is not a stack, and a slice that is not in the list', async () => {
    await parentRun();
    expect(await codes({ from: { step: 'build', slice: { index: 1 }, subStep: 'check' } })).toEqual([
      'invalid-step-path from: `build:01/check`: rerun from a step or a slice (`<step>[:<slice>]`), not from a sub-step',
    ]);
    expect(await codes({ from: { step: 'report', slice: { index: 1 } } })).toEqual([
      'invalid-step-path from: `report:01`: only a stack step has slices, and `report` is a command step',
    ]);
    expect(await codes({ from: { step: 'build', slice: { index: 4 } } })).toEqual(['unknown-slice from: `build:04`: no slice index 4 in a list of 3']);
    expect(await codes({ from: { step: 'build', slice: { id: 'auth' } } })).toEqual(['unknown-slice from: `build:auth`: no slice `auth` in a list of 3']);
  });

  it('refuses a pipeline whose reused steps changed ids or whose reused slices changed sub-steps', async () => {
    await parentRun();
    const renamed = await writePipeline('renamed.yaml', yaml.replace('id: prepare', 'id: setup').replace('cwd: a\n    run: echo base', 'cwd: a\n    run: echo base'));
    expect(await codes({ pipeline: renamed })).toEqual([
      `changed-step steps[0]: reused step 1 is command step \`setup\` now but was command step \`prepare\` in run ${PARENT}`,
    ]);
    // Renaming a sub-step is fine when no slice is reused, and refused when one is.
    const sub = await writePipeline('sub.yaml', yaml.replace('id: check', 'id: verify').replace('{{steps.implement', '{{steps.implement'));
    expect(await codes({ pipeline: sub })).toEqual([]);
    expect(await codes({ pipeline: sub, from: { step: 'build', slice: { index: 3 } } })).toEqual([
      `changed-step steps[2].steps: reused slice build/01-model had sub-steps implement, check in run ${PARENT}; the stack now has implement, verify`,
      `changed-step steps[2].steps: reused slice build/02-api had sub-steps implement, check in run ${PARENT}; the stack now has implement, verify`,
    ]);
  });

  it('refuses a point the parent did not reach', async () => {
    await parentRun({
      nodes: nodes => nodes.map(n => n.path === 'build/02-api/implement' ? { ...n, status: 'failed' } : n.path.startsWith('build/03') || n.path === 'report' ? { ...n, status: 'skipped' } : n),
    });
    expect(await codes({ from: { step: 'build', slice: { index: 2 } } })).toEqual([]);
    expect(await codes({ from: { step: 'build', slice: { index: 3 } } })).toEqual([
      `parent-not-reached from: run ${PARENT} did not reach the point: build/02-api/implement is failed`,
    ]);
    expect(await codes({ from: { step: 'report' } })).toEqual([
      `parent-not-reached from: run ${PARENT} did not reach the point: build/02-api/implement is failed, build/03-ui/implement is skipped, build/03-ui/check is skipped`,
    ]);
  });

  it('refuses a pipeline with other repos, and a `to` before the point', async () => {
    await parentRun();
    const third = await writePipeline('third.yaml', yaml.replace('  b: { type: git, base: main }', '  b: { type: git, base: main }\n  c: { type: git, base: main }'));
    expect(await codes({ pipeline: third })).toEqual(['repo-mismatch inputs: a rerun uses the parent\'s repos (a, b), but the pipeline declares a, b, c']);
    expect(await codes({ to: 'prepare' })).toEqual(['invalid-value to: `prepare` comes before the rerun point `build`']);
    expect(await codes({ to: 'nope' })).toEqual(['unknown-step to: `nope` is not a top-level step of stack-demo']);
    expect(await codes({ snapshot: true, pipeline: 'x.yaml' })).toEqual(['invalid-value pipeline: `snapshot` and `pipeline` exclude each other: the snapshot is the parent\'s pipeline']);
  });
});

describe('RerunPlanner: mode and extra context', () => {
  it('is a reforge without extra context by default', async () => {
    await parentRun();
    const result = await plan({});
    expect(result.ok && result.value.plan).toMatchObject({ mode: 'reforge', extraContext: [] });
  });

  it('rejects a patch without new extra context, inherited entries not counting', async () => {
    await parentRun();
    const parent = await store.readRun(PARENT);
    if (parent === undefined) {
      throw new Error('no parent');
    }
    await store.writeRun({ ...parent, extraContext: [{ kind: 'text', addedBy: PARENT, note: 'old', path: '/runs/p/note.md' }] });
    expect(await codes({ mode: 'patch' })).toEqual([
      'invalid-value extraContext: a patch needs extra context: say what to change with a text or a file',
    ]);
  });

  it('gives a reforge only `run` treatments', async () => {
    await parentRun();
    const result = await plan({ from: { step: 'build', slice: { index: 2 } } });
    const t = result.ok ? result.value.plan.treatments : undefined;
    expect(t?.of({ step: 'build', slice: { id: 'api' }, subStep: 'implement' })).toEqual({ treatment: 'run' });
    expect(t?.parentSlices('build')).toBeUndefined();
  });

  it('patches the nodes from the point with their own commit ranges, keyed by slice id; the rest run fresh', async () => {
    await parentRun({ nodes: nodes => nodes.map(n => (n.path === 'build/03-ui/check' ? { ...n, status: 'failed' } : n)) });
    const result = await plan({ mode: 'patch', from: { step: 'build', slice: { index: 2 } }, extraContext: { texts: ['use JWT'] } });
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    const t = result.value.plan.treatments;
    expect(t.parentSlices('build')).toEqual(['model', 'api', 'ui']);
    expect(t.of({ step: 'build', slice: { id: 'api' }, subStep: 'implement' })).toEqual({
      treatment: 'patch',
      previous: { run: PARENT, path: 'build/02-api/implement', outputs: {}, commits: { a: { from: 'a2', to: 'a3' }, b: { from: 'b0', to: 'b1' } } },
    });
    expect(t.of({ step: 'build', slice: { id: 'ui' }, subStep: 'implement' }).previous?.commits).toEqual({ b: { from: 'b1', to: 'b2' } });
    expect(t.of({ step: 'report' }).previous?.commits).toEqual({ a: { from: 'a3', to: 'a4' } });
    expect(t.of({ step: 'build', slice: { id: 'ui' }, subStep: 'check' })).toEqual({ treatment: 'fresh' });
    expect(t.of({ step: 'build', slice: { id: 'new' }, subStep: 'implement' })).toEqual({ treatment: 'fresh' });
    // Reused nodes have no treatment from the point.
    expect(t.of({ step: 'build', slice: { id: 'model' }, subStep: 'implement' })).toEqual({ treatment: 'fresh' });
    expect(t.previousResults().map(r => r.path)).toEqual(['build', 'build/02-api/implement', 'build/02-api/check', 'build/03-ui/implement', 'report']);
  });

  it('inherits the parent\'s entries and adds the new texts and files after them, unlabelled until the run exists', async () => {
    await parentRun();
    const parent = await store.readRun(PARENT);
    if (parent === undefined) {
      throw new Error('no parent');
    }
    await store.writeRun({
      ...parent,
      extraContext: [
        { kind: 'text', addedBy: '20261222-0900-aaa', note: 'old', path: '/runs/p/extra-context/20261222-0900-aaa/note.md' },
        { kind: 'file', addedBy: PARENT, source: '/src/a.md', path: '/runs/p/extra-context/x/a.md' },
      ],
    });
    await writeFile(join(project, 'notes.md'), 'n');
    const result = await plan({ extraContext: { texts: ['use JWT'], files: ['notes.md'] } });
    expect(result.ok && result.value.plan.extraContext).toEqual([
      { kind: 'text', addedBy: '20261222-0900-aaa', note: 'old' },
      { kind: 'file', addedBy: PARENT, source: '/src/a.md', from: '/runs/p/extra-context/x/a.md' },
      { kind: 'text', note: 'use JWT' },
      { kind: 'file', source: join(project, 'notes.md'), from: join(project, 'notes.md') },
    ]);
  });

  it('rejects a file outside the project, a missing file and an empty text', async () => {
    await parentRun();
    expect(await codes({ extraContext: { texts: [' '], files: ['../secret.md', '/etc/passwd', 'missing.md'] } })).toEqual([
      'invalid-value extraContext.texts[0]: an extra context text is empty',
      'file-outside-project extraContext.files[0]: file `../secret.md` must be a relative path inside the project root (no absolute path, no `..`)',
      'file-outside-project extraContext.files[1]: file `/etc/passwd` must be a relative path inside the project root (no absolute path, no `..`)',
      'file-not-found extraContext.files[2]: file `missing.md` does not exist (paths resolve against the project root)',
    ]);
  });

  it('resolves new targets to canonical form, slice by id, and keeps inherited targets', async () => {
    await parentRun();
    const parent = await store.readRun(PARENT);
    if (parent === undefined) {
      throw new Error('no parent');
    }
    await store.writeRun({ ...parent, extraContext: [{ kind: 'text', addedBy: PARENT, note: 'old', path: '/p/note-1.md', target: { step: 'build', slice: 'model' } }] });
    await writeFile(join(project, 'notes.md'), 'n');
    const result = await plan({
      mode: 'patch',
      from: { step: 'build', slice: { index: 2 } },
      extraContext: { texts: [{ text: 'api fix', target: 'build:02' }, { text: 'all', target: 'build' }, 'plain'], files: [{ path: 'notes.md', target: 'build:ui' }] },
    });
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    expect(result.value.plan.extraContext.map(entry => entry.target)).toEqual([
      { step: 'build', slice: 'model' }, { step: 'build', slice: 'api' }, { step: 'build' }, undefined, { step: 'build', slice: 'ui' },
    ]);
    expect(result.value.plan.warnings).toEqual([]);
  });

  it('rejects a new target before `from`, after `to`, on a command node, or matching nothing', async () => {
    await parentRun();
    expect(await codes({
      from: { step: 'build', slice: { index: 2 } },
      to: 'build',
      extraContext: { texts: [
        { text: 'a', target: 'build:01' },
        { text: 'b', target: 'build:model' },
        { text: 'c', target: 'report' },
        { text: 'd', target: 'build:api/implement' },
        { text: 'e', target: 'build:nope' },
        { text: 'f', target: 'build:09' },
        { text: 'g', target: 'not a path' },
        { text: 'h', target: 'build:api' },
      ] },
    })).toEqual([
      'invalid-value extraContext.texts[0].target: `build:01` comes before the rerun point `build:02`, so it is reused and won\'t run again; rerun from it or earlier',
      'invalid-value extraContext.texts[1].target: `build:model` comes before the rerun point `build:02`, so it is reused and won\'t run again; rerun from it or earlier',
      'invalid-value extraContext.texts[2].target: `report` is a command step: extra context only reaches agent steps',
      'invalid-value extraContext.texts[3].target: `build:api/implement` is a command step: extra context only reaches agent steps',
      `unknown-step extraContext.texts[4].target: \`build:nope\` is no step, slice or sub-step of stack-demo with the slices of run ${PARENT}`,
      'unknown-slice extraContext.texts[5].target: `build:09`: no slice 9 in a list of 3',
      'invalid-step-path extraContext.texts[6].target: `not a path` is not a step-path: write `<step>` or `<step>:<slice>`, where the slice is an index (`03`) or an id (`auth-api`)',
    ]);
  });

  it('rejects a new slice target on a stack whose slice list is written again, and keeps a stack target', async () => {
    await parentRun();
    const why = (text: string): string => `invalid-value extraContext.texts[0].target: \`${text}\` names a slice of \`build\`, but \`slice\` runs again in this rerun and writes a new slice list, so that slice may not exist or may be another one; target the stack \`build\` or the whole run, or rerun from after \`slice\``;
    for (const target of ['build:api', 'build:02', 'build:api/implement']) {
      expect(await codes({ from: { step: 'slice' }, extraContext: { texts: [{ text: 'x', target }] } })).toEqual([why(target)]);
    }
    const result = await plan({ from: { step: 'slice' }, extraContext: { texts: [{ text: 'x', target: 'build' }] } });
    expect(result.ok && result.value.plan.extraContext.map(entry => entry.target)).toEqual([{ step: 'build' }]);
  });

  it('never rejects an inherited target; one that matches nothing becomes a warning', async () => {
    await parentRun();
    const parent = await store.readRun(PARENT);
    if (parent === undefined) {
      throw new Error('no parent');
    }
    await store.writeRun({ ...parent, extraContext: [
      { kind: 'text', addedBy: PARENT, note: 'gone', path: '/p/note-1.md', target: { step: 'build', slice: 'gone' } },
      { kind: 'text', addedBy: PARENT, note: 'early', path: '/p/note-2.md', target: { step: 'slice' } },
    ] });
    const result = await plan({ from: { step: 'build', slice: { index: 2 } } });
    expect(result.ok && result.value.plan.warnings).toEqual([`extra context from rerun ${PARENT} for \`build:gone\` matches nothing in stack-demo; it is left out`]);
  });
});
