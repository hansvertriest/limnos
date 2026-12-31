import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pipeline } from '../pipeline/pipeline.js';
import { RUN_FORMAT_VERSION } from '../run/run.js';
import type { Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import { RunStore, UnknownFormatError } from './run-store.js';

let root: string;
let store: RunStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'limnos-store-'));
  store = new RunStore(join(root, 'runs'), () => new Date(2026, 11, 23, 14, 12));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    formatVersion: RUN_FORMAT_VERSION, id, pipeline: 'demo', pipelineFile: '/p.yaml', inputs: {}, repos: {},
    status: 'running', startedAt: '2026-12-23T14:12:00Z', costUsd: 0, tokens: { input: 0, output: 0 }, warnings: [], extraContext: [], ...overrides,
  };
}

function stepRun(path: string, order: number): StepRun {
  return { path, kind: 'command', status: 'succeeded', order, outputs: {}, commits: {} };
}

describe('RunStore', () => {
  it('creates run ids of the documented form, unique per call', async () => {
    const a = await store.createRun();
    const b = await store.createRun();
    expect(a).toMatch(/^20261223-1412-[0-9a-f]{3}$/);
    expect(a).not.toBe(b);
  });

  it('names a run after the slug it is given', async () => {
    const id = await store.createRun('checkout-v2');
    expect(id).toMatch(/^checkout-v2-20261223-1412-[0-9a-f]{3}$/);
    expect(RunStore.isRunId(id)).toBe(true);
    await store.writeRun(run(id));
    expect((await store.readRun(id))?.id).toBe(id);
  });

  it('lists a run with its scoping doc name, and without one when it has no file input', async () => {
    const named = await store.createRun('checkout-v2');
    await store.writeRun({ ...run(named), inputs: { scope: { type: 'file', source: '/home/me/Checkout v2.md', path: '/runs/x/inputs/scope.md' } } });
    const plain = await store.createRun();
    await store.writeRun({ ...run(plain), inputs: { brief: { type: 'text', value: 'hi' } } });
    const listed = await store.listRuns();
    expect(listed.find(r => r.id === named)?.scopingDoc).toBe('Checkout v2');
    expect(listed.find(r => r.id === plain)).not.toHaveProperty('scopingDoc');
  });

  it('writes and reads run.json, and refuses a format it does not know', async () => {
    const id = await store.createRun();
    await store.writeRun(run(id));
    expect((await store.readRun(id))?.id).toBe(id);
    await store.writeRun({ ...run(id), formatVersion: 99 });
    await expect(store.readRun(id)).rejects.toBeInstanceOf(UnknownFormatError);
    expect(await store.readRun('nope')).toBeUndefined();
  });

  it('reads a v1 run as a reforge without extra context', async () => {
    const id = '20261223-1000-aaa';
    const { extraContext: _dropped, ...v1 } = run(id, { parent: '20261222-0900-bbb', from: 'build' });
    await mkdir(store.runDir(id), { recursive: true });
    await writeFile(join(store.runDir(id), 'run.json'), JSON.stringify({ ...v1, formatVersion: 1 }));
    expect(await store.readRun(id)).toMatchObject({ formatVersion: 1, mode: 'reforge', extraContext: [] });
    expect((await store.listRuns())[0]).toMatchObject({ id, mode: 'reforge', hasExtraContext: false });
  });

  it('reads a v2 run as it is: a patch rerun keeps its mode and extra context', async () => {
    const id = '20261223-1100-ccc';
    const v2 = {
      formatVersion: 2, id, pipeline: 'demo', pipelineFile: '/p.yaml', inputs: {}, repos: {},
      parent: '20261222-0900-bbb', from: 'build', mode: 'patch',
      extraContext: [{ kind: 'text', addedBy: '20261222-0900-bbb', note: 'keep the API', path: 'extra-context/20261222-0900-bbb/note.md' }],
      status: 'succeeded', startedAt: '2026-12-23T11:00:00Z', costUsd: 0, tokens: { input: 0, output: 0 }, warnings: [],
    };
    await mkdir(store.runDir(id), { recursive: true });
    await writeFile(join(store.runDir(id), 'run.json'), JSON.stringify(v2));
    expect(await store.readRun(id)).toMatchObject({ formatVersion: 2, mode: 'patch', extraContext: v2.extraContext });
    expect((await store.listRuns())[0]).toMatchObject({ id, mode: 'patch', hasExtraContext: true });
  });

  it('reads a v3 run with every entry run-wide, and the texts of its shared note.md as one text', async () => {
    const id = '20261223-1000-aaa';
    const note = join(store.runDir(id), 'extra-context', id, 'note.md');
    const v3 = run(id, {
      parent: '20261222-0900-bbb', from: 'build', mode: 'patch',
      extraContext: [
        { kind: 'text', addedBy: id, note: 'one', path: note },
        { kind: 'file', addedBy: id, source: '/orig/a.md', path: '/x/a.md' },
        { kind: 'text', addedBy: id, note: 'two', path: note },
      ],
    });
    await mkdir(store.runDir(id), { recursive: true });
    await writeFile(join(store.runDir(id), 'run.json'), JSON.stringify({ ...v3, formatVersion: 3 }));
    expect((await store.readRun(id))?.extraContext).toEqual([
      { kind: 'text', addedBy: id, note: 'one\n\n---\n\ntwo', path: note },
      { kind: 'file', addedBy: id, source: '/orig/a.md', path: '/x/a.md' },
    ]);
    // Written back as v3 (orphan recovery, a cancel): the texts stay as stored, not merged.
    const read = await store.readRun(id);
    if (read === undefined) {
      throw new Error('no run');
    }
    await store.writeRun({ ...read, status: 'failed' });
    const raw = JSON.parse(await readFile(join(store.runDir(id), 'run.json'), 'utf8')) as { status: string; formatVersion: number; extraContext: unknown };
    expect(raw).toMatchObject({ status: 'failed', formatVersion: 3, extraContext: v3.extraContext });
  });

  it('copies extra context into extra-context/<added-by>/: each text as note-<n>.md, files under their names, targets kept', async () => {
    const id = await store.createRun();
    const parent = '20261222-0900-bbb';
    await writeFile(join(root, 'notes.md'), 'use JWT');
    await writeFile(join(root, 'note-1.md'), 'clash');
    const stored = await store.snapshotExtraContext(id, [
      { kind: 'text', addedBy: parent, note: 'first' },
      { kind: 'file', addedBy: parent, source: '/orig/notes.md', from: join(root, 'notes.md') },
      { kind: 'text', addedBy: id, note: 'second', target: { step: 'build', slice: 'auth-api' } },
      { kind: 'text', addedBy: id, note: 'third' },
      { kind: 'file', addedBy: id, source: join(root, 'note-1.md'), from: join(root, 'note-1.md'), target: { step: 'review' } },
    ]);
    const dir = join(store.runDir(id), 'extra-context');
    expect(stored.map(entry => entry.path)).toEqual([
      join(dir, parent, 'note-1.md'), join(dir, parent, 'notes.md'), join(dir, id, 'note-1.md'), join(dir, id, 'note-2.md'), join(dir, id, '2-note-1.md'),
    ]);
    expect(stored[1]).toMatchObject({ kind: 'file', source: '/orig/notes.md' });
    expect(stored.map(entry => entry.target)).toEqual([undefined, undefined, { step: 'build', slice: 'auth-api' }, undefined, { step: 'review' }]);
    expect(await readFile(join(dir, id, 'note-2.md'), 'utf8')).toBe('third\n');
    await store.writeRun(run(id, { extraContext: stored }));
    expect((await store.readRun(id))?.extraContext).toEqual(stored);
    const items = await store.readExtraContext(id);
    expect(items?.map(item => item.text)).toEqual(['first', 'use JWT', 'second', 'third', 'clash']);
    expect((await store.listRuns())[0]?.hasExtraContext).toBe(true);
  });

  it('treats anything that is not a run id as an unknown run, even if it names a folder with a run in it', async () => {
    const elsewhere = join(root, 'elsewhere');
    await mkdir(join(elsewhere, 'steps', 'a'), { recursive: true });
    await writeFile(join(elsewhere, 'run.json'), JSON.stringify(run('20261223-1000-aaa')));
    await writeFile(join(elsewhere, 'refs.json'), '{}');
    await writeFile(join(elsewhere, 'steps', 'a', 'status.json'), JSON.stringify(stepRun('a', 0)));
    expect(await store.readRun('../elsewhere')).toBeUndefined();
    expect(await store.readRefs('../elsewhere')).toBeUndefined();
    expect(await store.readStepRuns('../elsewhere')).toEqual([]);
    expect(await store.readStepRun('../elsewhere', 'a')).toBeUndefined();
    expect(await store.readTranscript('../elsewhere', 'a')).toBeUndefined();
    expect(() => store.runDir('../elsewhere')).toThrow('not a run id');
    expect(RunStore.isRunId('20261223-1412-a3f')).toBe(true);
    expect(RunStore.isRunId('20261223-1412-A3F')).toBe(false);
    expect(RunStore.isRunId('checkout-v2-20261223-1412-a3f')).toBe(true);
    expect(RunStore.isRunId('../20261223-1412-a3f')).toBe(false);
  });

  it('lists runs newest first, filtered and limited, skipping unreadable ones', async () => {
    await store.writeRun(run('20261223-1000-aaa', { startedAt: '2026-12-23T10:00:00Z' }));
    await store.writeRun(run('20261223-1100-bbb', { pipeline: 'other', startedAt: '2026-12-23T11:00:00Z' }));
    await store.writeRun(run('20261223-1200-ccc', { startedAt: '2026-12-23T12:00:00Z' }));
    await store.writeRun({ ...run('20261223-1300-ddd'), formatVersion: 99 });
    expect((await store.listRuns()).map(r => r.id)).toEqual(['20261223-1200-ccc', '20261223-1100-bbb', '20261223-1000-aaa']);
    expect((await store.listRuns({ pipeline: 'demo', limit: 1 })).map(r => r.id)).toEqual(['20261223-1200-ccc']);
  });

  it('orders runs started in the same minute by start time, not by their random suffix', async () => {
    await store.writeRun(run('20261223-1412-fff', { startedAt: '2026-12-23T14:12:01.000Z' }));
    await store.writeRun(run('20261223-1412-000', { startedAt: '2026-12-23T14:12:40.000Z' }));
    expect((await store.listRuns()).map(r => r.id)).toEqual(['20261223-1412-000', '20261223-1412-fff']);
  });

  it('orders runs by start time even when their ids sort the other way', async () => {
    await store.writeRun(run('zebra-20261223-0900-aaa', { startedAt: '2026-12-23T09:00:00Z' }));
    await store.writeRun(run('alpha-20261223-1000-bbb', { startedAt: '2026-12-23T10:00:00Z' }));
    await store.writeRun(run('20261224-0800-ccc', { startedAt: '2026-12-22T08:00:00Z' }));
    expect((await store.listRuns()).map(r => r.id)).toEqual(['alpha-20261223-1000-bbb', 'zebra-20261223-0900-aaa', '20261224-0800-ccc']);
  });

  it('keeps node state under steps/<storage path>/ and reads it back in run order', async () => {
    const id = await store.createRun();
    await store.writeStepRun(id, stepRun('report', 2));
    await store.writeStepRun(id, stepRun('build/01-data-model/implement', 1));
    await store.writeStepRun(id, stepRun('scope', 0));
    await store.writeOutputFile(id, 'scope', 'status.json', '{}');
    expect((await store.readStepRuns(id)).map(s => s.path)).toEqual(['scope', 'build/01-data-model/implement', 'report']);
    const dirs = await store.nodeDirs(id, 'build/01-data-model/implement');
    expect(dirs.out).toBe(join(store.runDir(id), 'steps/build/01-data-model/implement/out'));
    expect(() => store.appendLog(id, 'Not A Path', 'stdout', 'x')).toThrow();
  });

  it('appends transcripts and logs, and reads a command transcript from its logs', async () => {
    const id = await store.createRun();
    store.appendLog(id, 'lint', 'stdout', 'one\n');
    store.appendLog(id, 'lint', 'stdout', 'two\n');
    expect(await store.readTranscript(id, 'lint')).toEqual([{ type: 'log', stream: 'stdout', text: 'one\ntwo\n' }]);
    store.appendTranscript(id, 'scope', { type: 'message', role: 'assistant', text: 'hi' });
    expect(await store.readTranscript(id, 'scope')).toEqual([{ type: 'message', role: 'assistant', text: 'hi' }]);
    expect(await store.readTranscript(id, 'missing')).toBeUndefined();
  });

  it('reads a node\'s logs by stream, undefined when there is none', async () => {
    const id = await store.createRun();
    store.appendLog(id, 'lint', 'stderr', 'oops\n');
    expect(await store.readLog(id, 'lint', 'stderr')).toBe('oops\n');
    expect(await store.readLog(id, 'lint', 'stdout')).toBeUndefined();
    expect(await store.readLog('not-a-run', 'lint', 'stdout')).toBeUndefined();
  });

  it('reads the files of a node\'s context folder with their labels, sorted by name', async () => {
    const id = await store.createRun();
    const slice = await store.writeContextFile(id, 'build/01-a/implement', 'slice.json', '{"id":"a"}\n');
    const input = await store.writeContextFile(id, 'build/01-a/implement', 'input-goal.txt', 'ship it');
    expect(await store.readContext(id, 'build/01-a/implement')).toEqual([
      { label: 'input goal', path: input, text: 'ship it' },
      { label: 'current slice', path: slice, text: '{"id":"a"}\n' },
    ]);
    expect(await store.readContext(id, 'scope')).toEqual([]);
  });

  it('says where a node\'s files are without reading them', async () => {
    const id = await store.createRun();
    const input = await store.writeContextFile(id, 'scope', 'input-goal.txt', 'ship it');
    const files = await store.nodeFiles(id, { ...stepRun('scope', 0), outputs: { scope: 'out/scope.md' } });
    expect(files.outputs['scope']).toBe(join(dirname(input), '..', 'out', 'scope.md'));
    expect(files.transcript).toBe(join(dirname(input), '..', 'transcript.jsonl'));
    expect(files.logs.stderr).toBe(join(dirname(input), '..', 'stderr.log'));
    expect(files.context).toEqual([{ label: 'input goal', path: input }]);
  });

  it('snapshots the pipeline, its referenced files and file inputs', async () => {
    const project = join(root, 'project');
    await mkdir(join(project, 'context'), { recursive: true });
    await writeFile(join(project, 'p.yaml'), 'name: demo\n');
    await writeFile(join(project, 'context/a.md'), 'A');
    await writeFile(join(project, 'doc.md'), 'scope');
    const pipeline = { sourceFile: join(project, 'p.yaml'), referencedFiles: ['context/a.md'] } as unknown as Pipeline;
    const id = await store.createRun();
    const values = await store.snapshot(id, pipeline, project, {
      scope: { type: 'file', source: join(project, 'doc.md') },
      note: { type: 'text', value: 'hi' },
    });
    const dir = store.runDir(id);
    expect(await readFile(join(dir, 'pipeline/pipeline.yaml'), 'utf8')).toBe('name: demo\n');
    expect(await readFile(join(dir, 'pipeline/context/a.md'), 'utf8')).toBe('A');
    expect(values['scope']).toEqual({ type: 'file', source: join(project, 'doc.md'), path: join(dir, 'inputs/scope.md') });
    expect(values['note']).toEqual({ type: 'text', value: 'hi' });
    expect(store.snapshotFile(id, 'context/a.md')).toBe(join(dir, 'pipeline/context/a.md'));
    expect(() => store.snapshotFile(id, '../escape.md')).toThrow();
  });

  it('writes refs and appends events and run.log lines', async () => {
    const id = await store.createRun();
    await store.writeRefs(id, { a: { branch: `limnos/${id}/run`, sha: 'abc', slices: {} } });
    expect((await store.readRefs(id))?.['a']?.sha).toBe('abc');
    store.appendEvent(id, { runId: id, seq: 1, time: 't', type: 'Warning', message: 'x' });
    store.appendRunLog(id, 'hello');
    expect(await readFile(join(store.runDir(id), 'events.jsonl'), 'utf8')).toBe('{"runId":"' + id + '","seq":1,"time":"t","type":"Warning","message":"x"}\n');
    expect(await readFile(join(store.runDir(id), 'run.log'), 'utf8')).toBe('hello\n');
  });

  it('copies a node\'s own files from a parent run and moves its output paths into the new run', async () => {
    const parent = await store.createRun();
    const id = await store.createRun();
    const out = await store.writeOutputFile(parent, 'build', 'list.txt', 'stack');
    await store.writeStepRun(parent, { ...stepRun('build', 2), kind: 'stack', outputs: { list: out } });
    store.appendTranscript(parent, 'build', { type: 'message', role: 'assistant', text: 'hi' });
    await store.writeOutputFile(parent, 'build/01-a/implement', 'note.txt', 'slice');
    await store.writeStepRun(parent, stepRun('build/01-a/implement', 3));

    const copied = await store.copyNode(parent, id, 'build');
    expect(copied?.outputs).toEqual({ list: join(store.runDir(id), 'steps/build/out/list.txt') });
    expect(await readFile(join(store.runDir(id), 'steps/build/out/list.txt'), 'utf8')).toBe('stack');
    expect(await store.readTranscript(id, 'build')).toEqual([{ type: 'message', role: 'assistant', text: 'hi' }]);
    // The stack's slice folders are nodes of their own and are not copied with it.
    expect(await store.readStepRun(id, 'build/01-a/implement')).toBeUndefined();
    expect(await store.copyNode(parent, id, 'missing')).toBeUndefined();
  });

  it('adds step warnings to run.json one after another, keeps them when the run record is written again, and counts them in the summary', async () => {
    const id = await store.createRun();
    await store.writeRun(run(id));
    await Promise.all([
      store.appendStepWarning(id, { path: 'scope', message: 'one' }),
      store.writeRun(run(id, { status: 'succeeded' })),
      store.appendStepWarning(id, { path: 'build/01-a/implement', message: 'two' }),
    ]);
    // A run record held in memory has no stepWarnings: writing it keeps the stored list.
    await store.writeRun(run(id, { status: 'succeeded', warnings: ['engine'] }));
    const read = await store.readRun(id);
    expect(read).toMatchObject({ status: 'succeeded', formatVersion: 4, warnings: ['engine'] });
    expect(read?.stepWarnings).toEqual([{ path: 'scope', message: 'one' }, { path: 'build/01-a/implement', message: 'two' }]);
    expect((await store.listRuns())[0]?.stepWarnings).toBe(2);

    const quiet = await store.createRun();
    await store.writeRun(run(quiet, { startedAt: '2026-12-23T14:13:00Z' }));
    expect(JSON.parse(await readFile(join(store.runDir(quiet), 'run.json'), 'utf8'))).not.toHaveProperty('stepWarnings');
    expect((await store.listRuns())[0]).toMatchObject({ id: quiet, stepWarnings: 0 });
  });

  it('copies a node with its warnings', async () => {
    const parent = await store.createRun();
    const id = await store.createRun();
    await store.writeStepRun(parent, { ...stepRun('scope', 0), warnings: ['too many open questions'] });
    expect((await store.copyNode(parent, id, 'scope'))?.warnings).toEqual(['too many open questions']);
  });

  it('makes scratch stores that read existing runs from runs/ and write new ones elsewhere, removed by dispose', async () => {
    const parent = await store.createRun();
    await store.writeRun(run(parent));
    await store.writeOutputFile(parent, 'scope', 'a.md', 'parent output');
    await store.writeStepRun(parent, stepRun('scope', 0));

    const scratch = await store.scratch();
    const id = await scratch.store.createRun();
    expect(scratch.store.runDir(id).startsWith(scratch.dir)).toBe(true);
    expect(scratch.store.runDir(parent)).toBe(store.runDir(parent));
    expect((await scratch.store.readRun(parent))?.id).toBe(parent);
    const copied = await scratch.store.copyNode(parent, id, 'scope');
    expect(copied?.status).toBe('succeeded');
    expect(await readFile(join(scratch.store.runDir(id), 'steps/scope/out/a.md'), 'utf8')).toBe('parent output');

    expect((await store.listRuns()).map(summary => summary.id)).toEqual([parent]);
    await scratch.dispose();
    await expect(readFile(join(scratch.dir, id, 'steps/scope/out/a.md'))).rejects.toThrow();
  });
});
