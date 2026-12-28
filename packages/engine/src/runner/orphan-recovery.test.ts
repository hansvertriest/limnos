import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessTable } from '../config/engine-config.js';
import { EventBus } from '../events/event-bus.js';
import { EventJournal } from '../events/event-journal.js';
import { RUN_FORMAT_VERSION } from '../run/run.js';
import type { Run, RunOwner } from '../run/run.js';
import type { StepRun, StepStatus } from '../run/step-run.js';
import { RunStore } from '../store/run-store.js';
import { OrphanRecovery, RUN_ORPHANED_ERROR } from './orphan-recovery.js';

const NOW = new Date('2026-12-28T12:00:00Z');
const HOUR = 60 * 60 * 1000;

let root: string;
let store: RunStore;
let alive: Set<number>;
let recovery: OrphanRecovery;

const processes: ProcessTable = {
  self: { pid: 100, host: 'here' },
  isAlive: pid => alive.has(pid),
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'limnos-orphans-'));
  store = new RunStore(join(root, 'runs'), () => NOW);
  alive = new Set([100, 200]);
  recovery = new OrphanRecovery(store, new EventJournal(new EventBus(() => NOW), store), processes, () => NOW);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function node(path: string, order: number, status: StepStatus, kind: StepRun['kind'] = 'command'): StepRun {
  return { path, kind, status, order, outputs: {}, commits: {}, ...status !== 'pending' ? { startedAt: '2026-12-28T09:00:00Z' } : {} };
}

/** A run left as `running`, quiet since `lastWrite`, with a stack whose second slice was running. */
async function leftRunning(owner: RunOwner | undefined, lastWrite: Date): Promise<string> {
  const id = await store.createRun();
  const run: Run = {
    formatVersion: RUN_FORMAT_VERSION, id, pipeline: 'demo', pipelineFile: '/p.yaml', inputs: {}, repos: {},
    status: 'running', startedAt: '2026-12-28T08:00:00Z', costUsd: 0, tokens: { input: 0, output: 0 }, warnings: [], extraContext: [],
    ...owner !== undefined ? { owner } : {},
  };
  await store.writeRun(run);
  for (const stepRun of [
    node('plan', 0, 'succeeded', 'agent'),
    node('build', 1, 'running', 'stack'),
    node('build/01-a/implement', 1.1, 'succeeded', 'agent'),
    node('build/02-b/implement', 1.2, 'running', 'agent'),
    node('lint', 2, 'pending'),
  ]) {
    await store.writeStepRun(id, stepRun);
  }
  store.appendEvent(id, { runId: id, seq: 1, time: run.startedAt, type: 'RunStarted', pipeline: 'demo', repos: [], extraContext: 0 });
  store.appendEvent(id, { runId: id, seq: 2, time: run.startedAt, type: 'StepStarted', path: 'plan', kind: 'agent' });
  for (const file of ['run.json', 'events.jsonl']) {
    await utimes(join(store.runDir(id), file), lastWrite, lastWrite);
  }
  return id;
}

describe('orphan recovery', () => {
  it('ends a run whose owner died as a cancel would: running nodes failed, pending skipped, the run failed at its last write', async () => {
    const lastWrite = new Date(NOW.getTime() - 3 * HOUR);
    const id = await leftRunning({ pid: 300, host: 'here' }, lastWrite);
    expect(await recovery.recover()).toEqual([{ runId: id, failed: ['build', 'build/02-b/implement'] }]);
    const run = await store.readRun(id);
    expect(run).toMatchObject({ status: 'failed', error: RUN_ORPHANED_ERROR, finishedAt: lastWrite.toISOString(), durationMs: lastWrite.getTime() - Date.parse('2026-12-28T08:00:00Z') });
    const nodes = Object.fromEntries((await store.readStepRuns(id)).map(stepRun => [stepRun.path, stepRun]));
    expect(nodes['plan']?.status).toBe('succeeded');
    expect(nodes['build/01-a/implement']?.status).toBe('succeeded');
    expect(nodes['build/02-b/implement']).toMatchObject({ status: 'failed', error: RUN_ORPHANED_ERROR, finishedAt: lastWrite.toISOString() });
    expect(nodes['build']).toMatchObject({ status: 'failed', error: RUN_ORPHANED_ERROR });
    expect(nodes['lint']?.status).toBe('skipped');
    const events = (await readFile(join(store.runDir(id), 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { seq: number; type: string; path?: string });
    expect(events.slice(2).map(event => [event.seq, event.type, event.path])).toEqual([
      [3, 'StepFailed', 'build/02-b/implement'],
      [4, 'StepFailed', 'build'],
      [5, 'RunFailed', 'build'],
    ]);
    expect(await readFile(join(store.runDir(id), 'run.log'), 'utf8')).toContain(RUN_ORPHANED_ERROR);
    expect(await recovery.recover()).toEqual([]);
  });

  it('leaves a run alone whose owner is alive (a `limnos run` in a terminal), is this process, or ran on another host', async () => {
    const long = new Date(NOW.getTime() - 10 * HOUR);
    const ids = [
      await leftRunning({ pid: 200, host: 'here' }, long),
      await leftRunning({ pid: 100, host: 'here' }, long),
      await leftRunning({ pid: 300, host: 'elsewhere' }, long),
    ];
    expect(await recovery.recover()).toEqual([]);
    for (const id of ids) {
      expect((await store.readRun(id))?.status).toBe('running');
    }
  });

  it('ends a run without an owner only once it has been quiet for quietMs', async () => {
    const quiet = await leftRunning(undefined, new Date(NOW.getTime() - 2 * HOUR));
    const recent = await leftRunning(undefined, new Date(NOW.getTime() - 10 * 60 * 1000));
    expect((await recovery.recover()).map(run => run.runId)).toEqual([quiet]);
    expect((await store.readRun(recent))?.status).toBe('running');
    expect((await recovery.recover({ quietMs: 5 * 60 * 1000 })).map(run => run.runId)).toEqual([recent]);
  });

  it('writes a v2 orphan back as v2, keeping its mode and extra context', async () => {
    const id = await leftRunning({ pid: 300, host: 'here' }, new Date(NOW.getTime() - HOUR));
    const extraContext = [{ kind: 'text', addedBy: id, note: 'keep the API', path: `extra-context/${id}/note.md` }];
    const raw = JSON.parse(await readFile(join(store.runDir(id), 'run.json'), 'utf8')) as Record<string, unknown>;
    await writeFile(join(store.runDir(id), 'run.json'), JSON.stringify({ ...raw, formatVersion: 2, parent: '20261222-0900-bbb', from: 'build', mode: 'patch', extraContext }));
    await recovery.recover({ quietMs: 0 });
    const written = JSON.parse(await readFile(join(store.runDir(id), 'run.json'), 'utf8')) as Record<string, unknown>;
    expect(written).toMatchObject({ formatVersion: 2, status: 'failed', mode: 'patch', extraContext });
  });

  it('never touches a finished run', async () => {
    const id = await leftRunning({ pid: 300, host: 'here' }, new Date(NOW.getTime() - HOUR));
    const run = await store.readRun(id);
    if (run === undefined) {
      throw new Error('no run');
    }
    await store.writeRun({ ...run, status: 'succeeded' });
    expect(await recovery.recover()).toEqual([]);
  });
});
