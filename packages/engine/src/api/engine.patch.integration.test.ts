// Patch reruns of a four-slice stack over two throwaway git repos (never a real user repo). Every
// agent step is a stub executor: the slicer writes a slice list, and `implement` writes files in
// both repos. No Agent SDK call is made.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineEvent } from '../events/engine-event.js';
import { taskMessage } from '../execution/agent-step-executor.js';
import type { StepExecutor } from '../execution/step-executor.js';
import type { AgentInvocation, StepInvocation } from '../execution/step-invocation.js';
import type { Run } from '../run/run.js';
import type { RerunRequest } from '../run/run-request.js';
import { git, tempRoot } from '../testing/temp-repos.js';
import type { TempRoot } from '../testing/temp-repos.js';
import { createEngine } from './engine.js';
import type { Engine, StartResult } from './engine.js';

const PIPELINE = `name: patch-demo
inputs:
  a: { type: git, base: main }
  b: { type: git, base: main }
steps:
  - id: slice
    kind: agent
    prompt: Slice the work.
    git: { commit: none }
    outputs:
      - { name: slices, file: slices.json, type: slices }
  - id: build
    foreach:
      slices: { step: slice, output: slices }
    steps:
      - id: implement
        kind: agent
        prompt: Implement {{slice.id}}.
        outputs:
          - { name: notes, file: notes.md }
  - id: stamp
    kind: command
    cwd: workspace
    run: echo stamp >> a/shared.txt
`;

const ids = (...list: string[]) => list.map(id => ({ id, title: id.toUpperCase(), description: `Slice ${id}.` }));

/** How the stub agents behave in one test. */
interface Behaviour {
  /** The slice list the slicer writes, by whether it is patching. */
  slices(patching: boolean): { id: string; title: string; description: string; repos?: string[] }[];
  /**
   * `files`: each slice writes `<id>.txt` in both repos; `shared`: each appends its line to
   * `shared.txt` in repo a (so a patched slice conflicts with the replay of the next one).
   */
  layout: 'files' | 'shared';
  /** In `shared`: whether a patched agent resolves a replay conflict (or leaves the markers). */
  resolves: boolean;
}

let root: TempRoot;
let project: string;
let a: string;
let b: string;
let engine: Engine;
let behaviour: Behaviour;
/** Every agent invocation, with the files of its output dir as it started. */
let calls: { invocation: AgentInvocation; seeded: string[] }[];

beforeEach(async () => {
  root = await tempRoot('limnos-patch-');
  a = await root.repo('a');
  b = await root.repo('b');
  project = join(root.dir, 'project');
  await mkdir(join(project, 'pipelines'), { recursive: true });
  await writeFile(join(project, 'pipelines/patch-demo.yaml'), PIPELINE);
  behaviour = { slices: () => ids('s1', 's2', 's3', 's4'), layout: 'files', resolves: true };
  calls = [];
  const agent: StepExecutor = {
    async execute(invocation: StepInvocation) {
      if (invocation.kind !== 'agent') {
        throw new Error('not an agent');
      }
      calls.push({ invocation, seeded: (await readdir(invocation.outputDir)).sort() });
      const patching = invocation.patch !== undefined;
      if (invocation.prompt.startsWith('Slice')) {
        await writeFile(join(invocation.outputDir, 'slices.json'), JSON.stringify({ slices: behaviour.slices(patching) }));
        return { ok: true, finalMessage: 'sliced', durationMs: 1 };
      }
      const id = /Implement (\S+)\./.exec(invocation.prompt)?.[1] ?? '?';
      const version = patching ? 'v2' : 'v1';
      if (behaviour.layout === 'files') {
        const listed = behaviour.slices(patching).find(slice => slice.id === id)?.repos;
        for (const [, dir] of Object.entries(invocation.repoDirs).filter(([name]) => listed === undefined || listed.includes(name))) {
          const file = join(dir, `${id}.txt`);
          await writeFile(file, patching ? `${await readFile(file, 'utf8')}patched\n` : `${id} ${version}\n`);
        }
      } else {
        const file = join(invocation.repoDirs['a'] ?? '', 'shared.txt');
        const conflicted = (invocation.patch?.conflicts.length ?? 0) > 0;
        if (!conflicted || behaviour.resolves) {
          // Rewrites the whole file, markers gone: each slice's newest line (both sides kept), its own patched.
          const text = await readFile(file, 'utf8').catch(() => '');
          const lines = new Map<string, string>();
          for (const line of text.split('\n').filter(l => /^s\d v\d$/.test(l)).sort()) {
            lines.set(line.slice(0, 2), line);
          }
          lines.set(id, `${id} ${version}`);
          await writeFile(file, `${[...lines.values()].sort().join('\n')}\n`);
        }
      }
      await writeFile(join(invocation.outputDir, 'notes.md'), `${id} ${version}\n`);
      return { ok: true, finalMessage: `${id} done`, durationMs: 1, costUsd: 0.01 };
    },
  };
  engine = createEngine({ projectRoot: project, runsDir: join(root.dir, 'runs'), overrides: { executors: { agent } } });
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
  const { run } = await finish(await engine.startRun({ pipeline: 'pipelines/patch-demo.yaml', repos: { a, b } }));
  expect(run.status, run.error).toBe('succeeded');
  calls = [];
  return run;
}

function patch(parent: string, from: RerunRequest['from'], extra: Partial<RerunRequest> = {}) {
  return engine.rerun({ parent, from, mode: 'patch', extraContext: { texts: ['Use JWT.'] }, ...extra }).then(finish);
}

const branches = (repo: string, run: string) => git(repo, 'for-each-ref', '--format=%(refname:short) %(objectname)', `refs/heads/limnos/${run}/`);
const tip = (repo: string, run: string, key: string) => git(repo, 'rev-parse', `limnos/${run}/${key}`);
const ancestor = (repo: string, older: string, newer: string) => {
  try {
    git(repo, 'merge-base', '--is-ancestor', older, newer);
    return true;
  } catch {
    return false;
  }
};

async function statuses(runId: string): Promise<string[]> {
  return (await engine.getRun(runId))?.steps.map(s => `${s.path} ${s.status}${s.patchedFrom !== undefined ? ' patched' : ''}`) ?? [];
}

describe('patch rerun', () => {
  it('gives each slice of a two-slice patch its own notes, and slice 2 also slice 1\'s as the previous PR', async () => {
    behaviour.slices = () => ids('s1', 's2');
    const parent = await parentRun();
    const { run } = await patch(parent.id, { step: 'build' }, {
      extraContext: { texts: ['Use JWT.', { text: 'Fix the s1 API.', target: 'build:01' }, { text: 'Fix the s2 UI.', target: 'build:s2/implement' }] },
    });
    expect(run.status, run.error).toBe('succeeded');
    expect(run.extraContext.map(entry => entry.target)).toEqual([undefined, { step: 'build', slice: 's1' }, { step: 'build', slice: 's2', subStep: 'implement' }]);
    const labels = (prompt: string) => calls.find(call => call.invocation.prompt === prompt)?.invocation.context.filter(entry => entry.origin === 'extra-context').map(entry => entry.label);
    expect(labels('Implement s1.')).toEqual([
      `Additional context from the user for rerun ${run.id}`,
      `Additional context from the user for this step (build:s1), rerun ${run.id}`,
    ]);
    expect(labels('Implement s2.')).toEqual([
      `Additional context from the user for rerun ${run.id}`,
      `Additional context from the user for this step (build:s2/implement), rerun ${run.id}`,
      `Fixed in the previous PR: build:s1 (S1), rerun ${run.id}`,
    ]);
    const second = calls.find(call => call.invocation.prompt === 'Implement s2.')?.invocation.context.filter(entry => entry.origin === 'extra-context') ?? [];
    expect(await Promise.all(second.map(entry => readFile(entry.path, 'utf8')))).toEqual(['Use JWT.\n', 'Fix the s2 UI.\n', 'Fix the s1 API.\n']);
  });

  it('previews what each node will receive, with targets in user form, and warns about an inherited target that matches nothing', async () => {
    behaviour.slices = () => ids('s1', 's2');
    const parent = await parentRun();
    // An inherited entry whose slice is gone (written by hand: the planner would refuse it as new).
    const runFile = join(root.dir, 'runs', parent.id, 'run.json');
    const record = JSON.parse(await readFile(runFile, 'utf8')) as Run;
    await writeFile(runFile, JSON.stringify({ ...record, extraContext: [{ kind: 'text', addedBy: parent.id, note: 'old', path: runFile, target: { step: 'build', slice: 'gone' } }] }));
    const result = await engine.planRerun({
      parent: parent.id, from: { step: 'build' }, mode: 'patch',
      extraContext: { texts: ['Use JWT.', { text: 'Fix s1.', target: 'build:01' }, { text: 'Fix s2.', target: 'build:s2' }] },
    });
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    const p = result.preview;
    expect(p.extraContext.map(entry => entry.target)).toEqual(['build:gone', undefined, 'build:s1', 'build:s2']);
    expect(p.warnings).toEqual([`extra context from rerun ${parent.id} for \`build:gone\` matches nothing in patch-demo; it is left out`]);
    const row = (path: string) => p.nodes.find(node => node.path === path)?.extraContext;
    expect(row('build/01-s1/implement')).toEqual([{ entry: 1, relation: 'run-wide' }, { entry: 2, relation: 'own' }]);
    expect(row('build/02-s2/implement')).toEqual([{ entry: 1, relation: 'run-wide' }, { entry: 3, relation: 'own' }, { entry: 2, relation: 'earlier', acrossSlices: true }]);
    expect(row('slice')).toBeUndefined();
    expect(row('stamp')).toBeUndefined();
  });

  it('leaves another slice\'s note out of a slice\'s fingerprint', async () => {
    behaviour.slices = () => ids('s1', 's2');
    const parent = await parentRun();
    const { run } = await patch(parent.id, { step: 'build' }, { extraContext: { texts: [{ text: 'Fix the s2 UI.', target: 'build:s2' }] } });
    expect(run.status, run.error).toBe('succeeded');
    const component = async (id: string, slice: number) => (await engine.getStep(id, { step: 'build', slice: { index: slice }, subStep: 'implement' }))?.fingerprint?.components.extraContext;
    // Slice 1 got nothing, like in the parent; slice 2 got the note.
    expect(await component(run.id, 1)).toBe(await component(parent.id, 1));
    expect(await component(run.id, 2)).not.toBe(await component(parent.id, 2));
  });

  it('patches a middle slice (02 of 4) over 2 repos: 03 and 04 are restacked on top, the parent unchanged', async () => {
    const parent = await parentRun();
    const parentBranches = [branches(a, parent.id), branches(b, parent.id)];
    const { run, events } = await patch(parent.id, { step: 'build', slice: { index: 2 } });
    expect(run).toMatchObject({ status: 'succeeded', mode: 'patch', parent: parent.id });

    expect(await statuses(run.id)).toEqual([
      'slice reused', 'build succeeded patched',
      'build/01-s1/implement reused',
      'build/02-s2/implement succeeded patched',
      'build/03-s3/implement succeeded patched',
      'build/04-s4/implement succeeded patched',
      'stamp succeeded patched',
    ]);
    for (const repo of [a, b]) {
      // 02 starts exactly where the parent's 02 ended (a fast-forward), then gets the patch commit.
      expect(git(repo, 'rev-parse', `limnos/${run.id}/02-s2^`)).toBe(tip(repo, parent.id, '02-s2'));
      // 03 and 04 replay their own parent commits on the patched 02, keeping the messages.
      expect(ancestor(repo, tip(repo, run.id, '02-s2'), tip(repo, run.id, '03-s3'))).toBe(true);
      expect(ancestor(repo, tip(repo, run.id, '03-s3'), tip(repo, run.id, '04-s4'))).toBe(true);
      expect(git(repo, 'log', '-1', '--format=%s', `limnos/${run.id}/03-s3^`)).toBe('limnos(build/03-s3): changes from implement');
      expect(git(repo, 'show', `limnos/${run.id}/04-s4:s4.txt`)).toBe('s4 v1\npatched');
      expect(git(repo, 'show', `limnos/${run.id}/04-s4:s2.txt`)).toBe('s2 v1\npatched');
    }
    // The parent's branches and their commits never move (r16).
    expect([branches(a, parent.id), branches(b, parent.id)]).toEqual(parentBranches);

    const second = calls.find(call => call.invocation.prompt === 'Implement s2.');
    expect(second?.invocation.patch).toEqual({ previousRun: parent.id, previousOutputs: ['notes', 'summary'], conflicts: [] });
    expect(second?.seeded).toContain('notes.md');
    expect(second?.invocation.context.map(entry => entry.label)).toEqual([
      `Additional context from the user for rerun ${run.id}`, 'Your previous output notes', 'Your previous output summary',
    ]);
    expect(taskMessage(second?.invocation ?? ({} as AgentInvocation))).toContain(`You already ran this step in run ${parent.id}.`);

    const node = await engine.getStep(run.id, { step: 'build', slice: { index: 3 }, subStep: 'implement' });
    expect(node).toMatchObject({ patchedFrom: parent.id });
    expect(Object.keys(node?.replayed ?? {})).toEqual(['a', 'b']);
    expect(node?.fingerprint?.components.basis).toBeDefined();
    expect(events.filter(e => e.type === 'StepStarted' && e.patch === true)).toHaveLength(5);
    expect(events.filter(e => e.type === 'Replayed' && e.path === 'build/02-s2/implement')).toMatchObject([
      { repo: 'a', tip: tip(a, parent.id, '02-s2') }, { repo: 'b', tip: tip(b, parent.id, '02-s2') },
    ]);
  });

  it('hands a replay conflict to the agent: the conflict section opens its message and its commit concludes the replay', async () => {
    behaviour = { ...behaviour, layout: 'shared' };
    const parent = await parentRun();
    const { run, events } = await patch(parent.id, { step: 'build', slice: { index: 2 } }, { to: 'build' });
    expect(run.status, run.error).toBe('succeeded');
    const third = calls.find(call => call.invocation.prompt === 'Implement s3.');
    expect(third?.invocation.patch?.conflicts).toMatchObject([{ repo: 'a', files: ['shared.txt'] }]);
    const message = taskMessage(third?.invocation ?? ({} as AgentInvocation));
    expect(message.startsWith('## Replay conflict\nReplaying your previous commits onto the new base conflicted in a: shared.txt.')).toBe(true);
    expect(message.indexOf('## Replay conflict')).toBeLessThan(message.indexOf('## Patch'));
    expect(events.filter(e => e.type === 'Replayed' && e.conflicted !== undefined).map(e => e.type === 'Replayed' ? e.path : '')).toEqual([
      'build/03-s3/implement', 'build/04-s4/implement',
    ]);
    const node = await engine.getStep(run.id, { step: 'build', slice: { index: 3 }, subStep: 'implement' });
    expect(node?.resolvedConflicts).toEqual([{ repo: 'a', files: ['shared.txt'] }]);
    expect(git(a, 'show', `limnos/${run.id}/04-s4:shared.txt`)).toBe('s1 v1\ns2 v2\ns3 v2\ns4 v2');
    expect(git(a, 'log', '-1', '--format=%B', `limnos/${run.id}/03-s3`)).toContain('Replays');
    expect(git(join(root.dir, 'runs', run.id, 'workspace/a'), 'status', '--porcelain')).toBe('');
  });

  it('fails a command step whose replay conflicts, with the heads restored', async () => {
    behaviour = { ...behaviour, layout: 'shared' };
    const parent = await parentRun();
    const { run } = await patch(parent.id, { step: 'build', slice: { index: 4 } });
    expect(run.status).toBe('failed');
    expect(run.error).toContain('a command step can\'t resolve a conflict');
    const ws = join(root.dir, 'runs', run.id, 'workspace/a');
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(tip(a, run.id, '04-s4'));
    expect(git(ws, 'status', '--porcelain')).toBe('');
    expect((await engine.getRefs(run.id, 'a'))?.slices['04-s4']?.sha).toBe(tip(a, run.id, '04-s4'));
  });

  it('fails an agent that leaves conflict markers at its commit', async () => {
    behaviour = { ...behaviour, layout: 'shared', resolves: false };
    const parent = await parentRun();
    const { run } = await patch(parent.id, { step: 'build', slice: { index: 2 } });
    expect(run.status).toBe('failed');
    const node = await engine.getStep(run.id, { step: 'build', slice: { index: 3 }, subStep: 'implement' });
    expect(node).toMatchObject({ status: 'failed', error: 'the replay conflict is not resolved: a (shared.txt)' });
  });

  it('matches a patched slicer\'s new list by slice id: kept slices patched, a new one fresh, dropped ones warned about', async () => {
    const parent = await parentRun();
    // An inherited note for s2, which the new list drops.
    const runFile = join(root.dir, 'runs', parent.id, 'run.json');
    const record = JSON.parse(await readFile(runFile, 'utf8')) as Run;
    await writeFile(runFile, JSON.stringify({ ...record, extraContext: [{ kind: 'text', addedBy: parent.id, note: 'old', path: runFile, target: { step: 'build', slice: 's2' } }] }));
    behaviour = { ...behaviour, slices: patching => (patching ? ids('s1', 's3', 's5') : ids('s1', 's2', 's3', 's4')) };
    const { run, events } = await patch(parent.id, { step: 'slice' });
    expect(run.status, run.error).toBe('succeeded');
    expect(await statuses(run.id)).toEqual([
      'slice succeeded patched', 'build succeeded patched',
      'build/01-s1/implement succeeded patched',
      'build/02-s3/implement succeeded patched',
      'build/03-s5/implement succeeded',
      'stamp succeeded patched',
    ]);
    const fresh = calls.find(call => call.invocation.prompt === 'Implement s5.');
    expect(fresh?.invocation.patch).toBeUndefined();
    expect(fresh?.invocation.context.map(entry => entry.label)).toEqual([`Additional context from the user for rerun ${run.id}`]);
    expect(run.warnings).toEqual([
      `slice \`s2\` of \`build\` is no longer in the slice list, so its result from run ${parent.id} is left out`,
      `slice \`s4\` of \`build\` is no longer in the slice list, so its result from run ${parent.id} is left out`,
      `extra context from rerun ${parent.id} for \`build:s2\` is left out: slice \`s2\` is no longer in the slice list of \`build\``,
    ]);
    expect(events.filter(e => e.type === 'Warning')).toHaveLength(3);
    // s3 replays its own commit only: s2's file is gone, s3's is patched on top of s1.
    expect(git(a, 'show', `limnos/${run.id}/02-s3:s3.txt`)).toBe('s3 v1\npatched');
    expect(() => git(a, 'show', `limnos/${run.id}/02-s3:s2.txt`)).toThrow();
    expect(git(b, 'show', `limnos/${run.id}/03-s5:s5.txt`)).toBe('s5 v1');
  });

  it('replays a patched slice\'s commits only in the repos it still lists, warning about the dropped repo', async () => {
    const parent = await parentRun();
    behaviour = { ...behaviour, slices: patching => ids('s1', 's2', 's3', 's4').map(slice => (patching && slice.id === 's2' ? { ...slice, repos: ['a'] } : slice)) };
    const { run, events } = await patch(parent.id, { step: 'slice' });
    expect(run.status, run.error).toBe('succeeded');
    expect(git(a, 'show', `limnos/${run.id}/02-s2:s2.txt`)).toBe('s2 v1\npatched');
    // No slice branch in b, and none of s2's commits there: b's s3 sits on s1 directly.
    expect(() => git(b, 'rev-parse', '--verify', '--quiet', `limnos/${run.id}/02-s2`)).toThrow();
    expect(() => git(b, 'show', `limnos/${run.id}/03-s3:s2.txt`)).toThrow();
    const message = '`build/02-s2/implement` doesn\'t replay its previous commits in repo `b`: the slice no longer lists that repo, so they are left out';
    expect(run.warnings).toEqual([message]);
    expect(events.filter(e => e.type === 'Warning').map(e => (e.type === 'Warning' ? `${e.path} ${e.message}` : ''))).toEqual([`build/02-s2/implement ${message}`]);
  });

  it('rejects a patch without extra context before creating a run', async () => {
    const parent = await parentRun();
    const result = await engine.rerun({ parent: parent.id, from: { step: 'build' }, mode: 'patch' });
    expect(result.ok ? [] : result.errors.map(e => e.path)).toEqual(['extraContext']);
    expect(await engine.listRuns()).toHaveLength(1);
  });
});
