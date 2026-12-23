import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineEvent } from '../events/engine-event.js';
import { EventBus } from '../events/event-bus.js';
import { gitCli } from '../git/git-client.js';
import type { Refs } from '../run/refs.js';
import { git, tempRoot } from '../testing/temp-repos.js';
import type { TempRoot } from '../testing/temp-repos.js';
import { RunWorkspaceFactory } from './run-workspace.js';
import type { RunWorkspace } from './run-workspace.js';

let root: TempRoot;
let workspace: RunWorkspace;
let events: EngineEvent[];
let recorded: Refs[];

beforeEach(async () => {
  root = await tempRoot();
  const a = await root.repo('a');
  const b = await root.repo('b');
  const bus = new EventBus();
  events = [];
  recorded = [];
  bus.subscribe(event => {
    // r8: refs are recorded before git events are published.
    expect(recorded.length).toBeGreaterThan(0);
    events.push(event);
  });
  workspace = new RunWorkspaceFactory(gitCli, bus).create({
    runId: 'r1',
    workspaceDir: join(root.dir, 'run/workspace'),
    repos: [
      { name: 'a', path: a, base: 'main', baseSha: git(a, 'rev-parse', 'main') },
      { name: 'b', path: b, base: 'main', baseSha: git(b, 'rev-parse', 'main') },
    ],
    recordRefs: refs => {
      recorded.push(refs);
      return Promise.resolve();
    },
  });
});

afterEach(async () => {
  await root.remove();
});

describe('RunWorkspace', () => {
  it('binds each repo to a worktree under the workspace and the run branch', () => {
    expect(workspace.bindings.map(b => [b.name, b.worktree, b.branch])).toEqual([
      ['a', join(root.dir, 'run/workspace/a'), 'limnos/r1'],
      ['b', join(root.dir, 'run/workspace/b'), 'limnos/r1'],
    ]);
  });

  it('prepares a worktree per repo on limnos/<run-id> and records refs', async () => {
    const refs = await workspace.prepare();
    expect(await readFile(join(root.dir, 'run/workspace/a/README.md'), 'utf8')).toBe('# a\n');
    expect(git(join(root.dir, 'run/workspace/b'), 'branch', '--show-current')).toBe('limnos/r1');
    expect(git(join(root.dir, 'a'), 'branch', '--show-current')).toBe('main');
    expect(refs['a']).toEqual({ branch: 'limnos/r1', sha: git(join(root.dir, 'a'), 'rev-parse', 'main'), slices: {} });
    expect(events.map(e => e.type === 'BranchCreated' && e.repo)).toEqual(['a', 'b']);
  });

  it('auto-commits only the repos with changes', async () => {
    await workspace.prepare();
    await writeFile(join(root.dir, 'run/workspace/b/x.txt'), 'x');
    const outcome = await workspace.commitStep({ step: 'lint' }, 'auto');
    const bSha = git(join(root.dir, 'run/workspace/b'), 'rev-parse', 'HEAD');
    expect(outcome).toEqual({ ok: true, commits: { b: bSha } });
    expect(git(join(root.dir, 'b'), 'log', '-1', '--format=%s', 'limnos/r1')).toBe('limnos(lint): changes from step lint');
    expect(git(join(root.dir, 'a'), 'rev-list', '--count', 'limnos/r1')).toBe('1');
    expect(workspace.tips()['b']?.sha).toBe(bSha);
    expect(recorded.at(-1)?.['b']?.sha).toBe(bSha);
    const committed = events.filter(e => e.type === 'Committed');
    expect(committed).toEqual([expect.objectContaining({ repo: 'b', sha: bSha, path: 'lint', branch: 'limnos/r1' })]);
  });

  it('names the slice in the commit message of a sub-step', async () => {
    await workspace.prepare();
    await writeFile(join(root.dir, 'run/workspace/a/x.txt'), 'x');
    await workspace.commitStep({ step: 'build', slice: { index: 2, total: 3, id: 'auth-api' }, subStep: 'implement' }, 'auto');
    expect(git(join(root.dir, 'a'), 'log', '-1', '--format=%s', 'limnos/r1')).toBe('limnos(build/02-auth-api): changes from implement');
  });

  it('fails a commit: none step that changed files, and passes one that did not', async () => {
    await workspace.prepare();
    expect(await workspace.commitStep({ step: 'check' }, 'none')).toEqual({ ok: true, commits: {} });
    await writeFile(join(root.dir, 'run/workspace/a/x.txt'), 'x');
    const outcome = await workspace.commitStep({ step: 'check' }, 'none');
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.error).toContain('a (x.txt)');
  });
});
