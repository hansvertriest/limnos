import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineEvent } from '../events/engine-event.js';
import { EventBus } from '../events/event-bus.js';
import { gitCli } from '../git/git-client.js';
import type { GitClient, GitClientFactory } from '../git/git-client.js';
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
      ['a', join(root.dir, 'run/workspace/a'), 'limnos/r1/run'],
      ['b', join(root.dir, 'run/workspace/b'), 'limnos/r1/run'],
    ]);
  });

  it('prepares a worktree per repo on limnos/<run-id> and records refs', async () => {
    const refs = await workspace.prepare();
    expect(await readFile(join(root.dir, 'run/workspace/a/README.md'), 'utf8')).toBe('# a\n');
    expect(git(join(root.dir, 'run/workspace/b'), 'branch', '--show-current')).toBe('limnos/r1/run');
    expect(git(join(root.dir, 'a'), 'branch', '--show-current')).toBe('main');
    expect(refs['a']).toEqual({ branch: 'limnos/r1/run', sha: git(join(root.dir, 'a'), 'rev-parse', 'main'), slices: {} });
    expect(events.map(e => e.type === 'BranchCreated' && e.repo)).toEqual(['a', 'b']);
  });

  it('auto-commits only the repos with changes', async () => {
    await workspace.prepare();
    await writeFile(join(root.dir, 'run/workspace/b/x.txt'), 'x');
    const outcome = await workspace.commitStep({ step: 'lint' }, 'auto');
    const bSha = git(join(root.dir, 'run/workspace/b'), 'rev-parse', 'HEAD');
    expect(outcome).toEqual({ ok: true, commits: { b: bSha } });
    expect(git(join(root.dir, 'b'), 'log', '-1', '--format=%s', 'limnos/r1/run')).toBe('limnos(lint): changes from step lint');
    expect(git(join(root.dir, 'a'), 'rev-list', '--count', 'limnos/r1/run')).toBe('1');
    expect(workspace.tips()['b']?.sha).toBe(bSha);
    expect(recorded.at(-1)?.['b']?.sha).toBe(bSha);
    const committed = events.filter(e => e.type === 'Committed');
    expect(committed).toEqual([expect.objectContaining({ repo: 'b', sha: bSha, path: 'lint', branch: 'limnos/r1/run' })]);
  });

  it('names the slice in the commit message of a sub-step', async () => {
    await workspace.prepare();
    await writeFile(join(root.dir, 'run/workspace/a/x.txt'), 'x');
    await workspace.commitStep({ step: 'build', slice: { index: 2, total: 3, id: 'auth-api' }, subStep: 'implement' }, 'auto');
    expect(git(join(root.dir, 'a'), 'log', '-1', '--format=%s', 'limnos/r1/run')).toBe('limnos(build/02-auth-api): changes from implement');
  });

  it('fails a commit: none step that changed files, and passes one that did not', async () => {
    await workspace.prepare();
    expect(await workspace.commitStep({ step: 'check' }, 'none')).toEqual({ ok: true, commits: {} });
    await writeFile(join(root.dir, 'run/workspace/a/x.txt'), 'x');
    const outcome = await workspace.commitStep({ step: 'check' }, 'none');
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.error).toContain('a (x.txt)');
  });

  describe('a failure halfway', () => {
    /** The real git client, except that `method` fails for paths ending in `/b`. */
    function failingOnB(method: 'addWorktree' | 'createBranch'): GitClientFactory {
      return path => {
        const real = gitCli(path);
        const fail = path.endsWith('/b') || path.endsWith('/workspace/b');
        return Object.assign(Object.create(real) as GitClient, fail ? { [method]: () => Promise.reject(new Error(`${method} failed`)) } : {});
      };
    }
    const workspaceWith = (git: GitClientFactory) => new RunWorkspaceFactory(git, new EventBus()).create({
      runId: 'r2',
      workspaceDir: join(root.dir, 'run2/workspace'),
      repos: workspace.bindings.map(({ name, path, base, baseSha }) => ({ name, path, base, baseSha })),
      recordRefs: () => Promise.resolve(),
    });

    it('removes the worktrees and branches a failed prepare made', async () => {
      const failing = workspaceWith(failingOnB('addWorktree'));
      await expect(failing.prepare()).rejects.toThrow('addWorktree failed');
      const a = join(root.dir, 'a');
      expect(git(a, 'branch', '--list', 'limnos/r2/*')).toBe('');
      expect(git(a, 'worktree', 'list').split('\n')).toHaveLength(1);
      expect(failing.tips()).toEqual({});
    });

    it('puts every repo back on its head and deletes the branch when opening a slice fails', async () => {
      const failing = workspaceWith(failingOnB('createBranch'));
      await failing.prepare();
      const slice = { step: 'build', slice: { index: 1, total: 1, id: 'model' } };
      await expect(failing.openSlice(slice, undefined)).rejects.toThrow('createBranch failed');
      const wsA = join(root.dir, 'run2/workspace/a');
      expect(git(wsA, 'branch', '--show-current')).toBe('limnos/r2/run');
      expect(git(wsA, 'branch', '--list', 'limnos/r2/01-model')).toBe('');
      expect(failing.tips()['a']?.slices).toEqual({});
    });
  });

  describe('commits a step made itself', () => {
    const ws = (repo: string) => join(root.dir, 'run/workspace', repo);
    const selfCommit = (repo: string, file: string) => {
      git(ws(repo), 'add', '--all');
      git(ws(repo), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', `self ${file}`);
      return git(ws(repo), 'rev-parse', 'HEAD');
    };

    it('adopts them under auto: refs, the commits and a Committed event', async () => {
      await workspace.prepare();
      await writeFile(join(ws('a'), 'self.txt'), 's');
      const sha = selfCommit('a', 'self.txt');
      const outcome = await workspace.commitStep({ step: 'impl' }, 'auto');
      expect(outcome).toEqual({ ok: true, commits: { a: sha } });
      expect(workspace.tips()['a']?.sha).toBe(sha);
      expect(recorded.at(-1)?.['a']?.sha).toBe(sha);
      expect(events.filter(e => e.type === 'Committed')).toEqual([expect.objectContaining({ repo: 'a', sha, path: 'impl', branch: 'limnos/r1/run' })]);
    });

    it('adopts them and then commits what is left uncommitted on top', async () => {
      await workspace.prepare();
      await writeFile(join(ws('a'), 'self.txt'), 's');
      const own = selfCommit('a', 'self.txt');
      await writeFile(join(ws('a'), 'left.txt'), 'l');
      const outcome = await workspace.commitStep({ step: 'impl' }, 'auto');
      const top = git(ws('a'), 'rev-parse', 'HEAD');
      expect(git(ws('a'), 'rev-parse', 'HEAD^')).toBe(own);
      expect(outcome).toEqual({ ok: true, commits: { a: top } });
      expect(workspace.tips()['a']?.sha).toBe(top);
    });

    it('fails a commit: none step that committed', async () => {
      await workspace.prepare();
      await writeFile(join(ws('a'), 'self.txt'), 's');
      const sha = selfCommit('a', 'self.txt');
      const outcome = await workspace.commitStep({ step: 'check' }, 'none');
      expect(outcome).toEqual({ ok: false, error: `the step has \`git.commit: none\` but changed files in a (its own commits up to ${sha.slice(0, 7)})` });
      expect(workspace.tips()['a']?.sha).not.toBe(sha);
    });

    it('fails a slice node that committed in a repo the slice does not list', async () => {
      await workspace.prepare();
      const opened = await workspace.openSlice({ step: 'build', slice: { index: 1, total: 1, id: 'model' } }, ['a']);
      await writeFile(join(ws('b'), 'stray.txt'), 's');
      selfCommit('b', 'stray.txt');
      const outcome = await workspace.commitStep({ step: 'build', slice: { index: 1, total: 1, id: 'model' }, subStep: 'implement' }, 'auto', opened.repos);
      expect(outcome.ok).toBe(false);
      expect(!outcome.ok && outcome.error).toContain('b (its own commits up to');
    });

    it('fails a step that switched branch or rewrote the branch', async () => {
      await workspace.prepare();
      git(ws('a'), 'checkout', '--quiet', '-b', 'elsewhere');
      const switched = await workspace.commitStep({ step: 'impl' }, 'auto');
      expect(switched).toEqual({ ok: false, error: 'the step left branch `limnos/r1/run` in repo a (now on `elsewhere`); steps must not switch branches' });
      git(ws('a'), 'checkout', '--quiet', 'limnos/r1/run');
      git(ws('a'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--amend', '-m', 'rewritten');
      const rewritten = await workspace.commitStep({ step: 'impl' }, 'auto');
      expect(!rewritten.ok && rewritten.error).toContain('rewrote branch `limnos/r1/run` in repo a');
    });
  });

  describe('slices', () => {
    const slice = (index: number, id: string) => ({ step: 'build', slice: { index, total: 3, id } });
    const ws = (repo: string) => join(root.dir, 'run/workspace', repo);

    it('stacks each slice on that repo\'s previous slice branch, only in the repos it lists', async () => {
      await workspace.prepare();
      const first = await workspace.openSlice(slice(1, 'model'), ['a']);
      expect(first).toEqual({ branch: 'limnos/r1/01-model', repos: ['a'] });
      expect(git(ws('a'), 'branch', '--show-current')).toBe('limnos/r1/01-model');
      expect(git(ws('b'), 'branch', '--show-current')).toBe('limnos/r1/run');
      await writeFile(join(ws('a'), 'model.txt'), 'm');
      const one = await workspace.commitStep({ ...slice(1, 'model'), subStep: 'implement' }, 'auto', first.repos);
      const aOne = one.ok ? one.commits['a'] ?? '' : '';
      expect(git(ws('a'), 'log', '-1', '--format=%s')).toBe('limnos(build/01-model): changes from implement');

      // Slice 2 lists every repo: in a it starts at slice 1's tip, in b at the run branch.
      const second = await workspace.openSlice(slice(2, 'api'), undefined);
      expect(second.repos).toEqual(['a', 'b']);
      expect(git(ws('a'), 'rev-parse', 'HEAD')).toBe(aOne);
      expect(git(ws('b'), 'rev-parse', 'HEAD')).toBe(git(ws('b'), 'rev-parse', 'limnos/r1/run'));
      await writeFile(join(ws('b'), 'api.txt'), 'b');
      await workspace.commitStep({ ...slice(2, 'api'), subStep: 'implement' }, 'auto', second.repos);

      // Slice 3 lists only b: a keeps slice 2 as its top.
      await workspace.openSlice(slice(3, 'ui'), ['b']);
      const tips = workspace.tips();
      expect(Object.keys(tips['a']?.slices ?? {})).toEqual(['01-model', '02-api']);
      expect(Object.keys(tips['b']?.slices ?? {})).toEqual(['02-api', '03-ui']);
      expect(tips['a']?.slices['02-api']).toEqual({ branch: 'limnos/r1/02-api', sha: aOne });
      expect(tips['b']?.slices['03-ui']?.sha).toBe(git(ws('b'), 'rev-parse', 'limnos/r1/02-api'));
      expect(tips['a']?.sha).toBe(git(ws('a'), 'rev-parse', 'limnos/r1/run'));
      expect(recorded.at(-1)).toEqual(tips);
      expect(git(ws('a'), 'branch', '--show-current')).toBe('limnos/r1/02-api');
      expect(git(ws('b'), 'branch', '--show-current')).toBe('limnos/r1/03-ui');
      const created = events.filter(e => e.type === 'BranchCreated' && e.path !== undefined).map(e => e.type === 'BranchCreated' && `${e.repo} ${e.branch} ${e.path ?? ''}`);
      expect(created).toEqual([
        'a limnos/r1/01-model build/01-model', 'a limnos/r1/02-api build/02-api', 'b limnos/r1/02-api build/02-api', 'b limnos/r1/03-ui build/03-ui',
      ]);
    });

    it('fails a node that changed a repo the slice does not list', async () => {
      await workspace.prepare();
      const opened = await workspace.openSlice(slice(1, 'model'), ['a']);
      await writeFile(join(ws('b'), 'stray.txt'), 'x');
      const outcome = await workspace.commitStep({ ...slice(1, 'model'), subStep: 'implement' }, 'auto', opened.repos);
      expect(outcome).toEqual({ ok: false, error: 'changed files in b (stray.txt), a repo slice 01-model doesn\'t list (it lists a)' });
      expect(git(ws('a'), 'rev-list', '--count', 'HEAD')).toBe('1');
    });

    it('commits after the stack on the top of each repo\'s stack', async () => {
      await workspace.prepare();
      await workspace.openSlice(slice(1, 'model'), ['a']);
      await writeFile(join(ws('a'), 'report.txt'), 'r');
      await writeFile(join(ws('b'), 'report.txt'), 'r');
      const outcome = await workspace.commitStep({ step: 'report' }, 'auto');
      expect(outcome.ok).toBe(true);
      const tips = workspace.tips();
      expect(tips['a']?.slices['01-model']?.sha).toBe(git(ws('a'), 'rev-parse', 'limnos/r1/01-model'));
      expect(git(ws('a'), 'log', '-1', '--format=%s', 'limnos/r1/01-model')).toBe('limnos(report): changes from step report');
      expect(tips['b']?.sha).toBe(git(ws('b'), 'rev-parse', 'limnos/r1/run'));
      expect(events.filter(e => e.type === 'Committed').map(e => e.type === 'Committed' && `${e.repo} ${e.branch}`)).toEqual(['a limnos/r1/01-model', 'b limnos/r1/run']);
    });
  });

  describe('replays', () => {
    const ws = (repo: string) => join(root.dir, 'run/workspace', repo);
    /** A parent's node: two commits on a side branch of repo a from main. */
    async function parentRange(content: string): Promise<{ from: string; to: string; commits: string[] }> {
      const a = join(root.dir, 'a');
      const from = git(a, 'rev-parse', 'main');
      git(a, 'checkout', '--quiet', '-b', 'parent');
      await writeFile(join(a, 'shared.txt'), content);
      git(a, 'add', '--all');
      git(a, 'commit', '--quiet', '-m', 'parent one');
      const one = git(a, 'rev-parse', 'HEAD');
      await writeFile(join(a, 'more.txt'), 'more\n');
      git(a, 'add', '--all');
      git(a, 'commit', '--quiet', '-m', 'parent two');
      const to = git(a, 'rev-parse', 'HEAD');
      git(a, 'checkout', '--quiet', 'main');
      return { from, to, commits: [one, to] };
    }
    const node = { step: 'implement' };

    it('fast-forwards when the head is still where the range started, and the node\'s commit is its tip', async () => {
      const range = await parentRange('parent\n');
      await workspace.prepare();
      const outcome = await workspace.replay(node, { a: range });
      expect(outcome).toEqual({ replayed: { a: range.commits }, conflicts: [] });
      expect(git(ws('a'), 'rev-parse', 'HEAD')).toBe(range.to);
      expect(workspace.tips()['a']?.sha).toBe(range.to);
      expect(events.filter(e => e.type === 'Replayed')).toMatchObject([{ repo: 'a', branch: 'limnos/r1/run', path: 'implement', commits: range.commits, tip: range.to }]);
      expect(await workspace.commitStep(node, 'auto')).toEqual({ ok: true, commits: { a: range.to } });
      expect(git(join(root.dir, 'a'), 'rev-parse', 'parent')).toBe(range.to);
    });

    it('cherry-picks onto a moved head keeping the messages, and commits the node\'s work on top', async () => {
      const range = await parentRange('parent\n');
      await workspace.prepare();
      await writeFile(join(ws('a'), 'other.txt'), 'x');
      await workspace.commitStep({ step: 'before' }, 'auto');
      await workspace.replay(node, { a: range });
      expect(git(ws('a'), 'log', '-2', '--format=%s')).toBe('parent two\nparent one');
      await writeFile(join(ws('a'), 'work.txt'), 'w');
      const result = await workspace.commitStep(node, 'auto');
      const head = git(ws('a'), 'rev-parse', 'HEAD');
      expect(result).toEqual({ ok: true, commits: { a: head } });
      expect(git(ws('a'), 'log', '-1', '--format=%B')).toContain(`Replays ${range.commits.map(c => c.slice(0, 7)).join(', ')}`);
      // The parent's commits are untouched.
      expect(git(join(root.dir, 'a'), 'rev-parse', 'parent')).toBe(range.to);
    });

    it('leaves a conflict as one squashed apply, refuses to commit it unresolved, and concludes it once resolved', async () => {
      const range = await parentRange('parent\n');
      await workspace.prepare();
      await writeFile(join(ws('a'), 'shared.txt'), 'new base\n');
      await workspace.commitStep({ step: 'before' }, 'auto');
      const start = git(ws('a'), 'rev-parse', 'HEAD');
      const outcome = await workspace.replay(node, { a: range });
      expect(outcome.conflicts).toEqual([{ repo: 'a', files: ['shared.txt'], commits: range.commits }]);
      expect(git(ws('a'), 'rev-parse', 'HEAD')).toBe(start);
      expect(events.filter(e => e.type === 'Replayed')).toMatchObject([{ repo: 'a', commits: range.commits, conflicted: ['shared.txt'] }]);

      const refused = await workspace.commitStep(node, 'auto');
      expect(refused).toEqual({ ok: false, error: 'the replay conflict is not resolved: a (shared.txt)' });
      // Staged, but with the markers still in: still refused.
      git(ws('a'), 'add', '--all');
      expect((await workspace.commitStep(node, 'auto')).ok).toBe(false);

      await writeFile(join(ws('a'), 'shared.txt'), 'new base and parent\n');
      const done = await workspace.commitStep(node, 'auto');
      const head = git(ws('a'), 'rev-parse', 'HEAD');
      expect(done).toEqual({ ok: true, commits: { a: head } });
      expect(git(ws('a'), 'rev-parse', 'HEAD^')).toBe(start);
      expect(git(ws('a'), 'show', 'HEAD:more.txt')).toBe('more');
      expect(git(ws('a'), 'log', '-1', '--format=%B')).toContain('Replays');
    });

    /** A parent range in repo a that changes `bin` (binary) and `m.txt` and renames `r.txt`; the new base changes `bin` and deletes the other two. */
    async function binaryAndDeleteConflict(): Promise<{ range: { from: string; to: string }; start: string }> {
      await workspace.prepare();
      const a = ws('a');
      await writeFile(join(a, 'bin'), Buffer.from([0, 1, 2]));
      await writeFile(join(a, 'm.txt'), 'm\n');
      await writeFile(join(a, 'r.txt'), 'r\n');
      await workspace.commitStep({ step: 'base' }, 'auto');
      const from = git(a, 'rev-parse', 'HEAD');
      git(a, 'checkout', '--quiet', '-b', 'parent');
      await writeFile(join(a, 'bin'), Buffer.from([0, 9, 9]));
      await writeFile(join(a, 'm.txt'), 'm parent\n');
      git(a, 'mv', 'r.txt', 'renamed.txt');
      git(a, 'add', '--all');
      git(a, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'parent');
      const to = git(a, 'rev-parse', 'HEAD');
      git(a, 'checkout', '--quiet', 'limnos/r1/run');
      await writeFile(join(a, 'bin'), Buffer.from([0, 5, 5]));
      git(a, 'rm', '--quiet', 'm.txt', 'r.txt');
      await workspace.commitStep({ step: 'before' }, 'auto');
      return { range: { from, to }, start: git(a, 'rev-parse', 'HEAD') };
    }

    it('hands binary, modify/delete and rename/delete conflicts over as conflicts, and refuses them untouched', async () => {
      const { range, start } = await binaryAndDeleteConflict();
      const outcome = await workspace.replay(node, { a: range });
      expect(outcome.conflicts).toMatchObject([{ repo: 'a', files: ['bin', 'm.txt', 'renamed.txt'] }]);
      expect(git(ws('a'), 'rev-parse', 'HEAD')).toBe(start);
      expect(await workspace.commitStep(node, 'auto')).toEqual({ ok: false, error: 'the replay conflict is not resolved: a (bin, m.txt, renamed.txt)' });
      // Resolving only the binary file by writing it is not enough while the others stay as the conflict left them.
      await writeFile(join(ws('a'), 'bin'), Buffer.from([0, 5, 9]));
      expect(await workspace.commitStep(node, 'auto')).toEqual({ ok: false, error: 'the replay conflict is not resolved: a (m.txt, renamed.txt)' });
    });

    it('commits binary and delete conflicts the agent resolved: written, `git add`ed or `git rm`ed', async () => {
      const { range, start } = await binaryAndDeleteConflict();
      await workspace.replay(node, { a: range });
      await writeFile(join(ws('a'), 'bin'), Buffer.from([0, 5, 9]));
      git(ws('a'), 'add', 'm.txt');
      git(ws('a'), 'rm', '--quiet', 'renamed.txt');
      const done = await workspace.commitStep(node, 'auto');
      expect(done.ok).toBe(true);
      expect(git(ws('a'), 'rev-parse', 'HEAD^')).toBe(start);
      expect(git(ws('a'), 'show', 'HEAD:m.txt')).toBe('m parent');
      expect(git(ws('a'), 'ls-tree', '--name-only', 'HEAD')).not.toContain('renamed.txt');
      expect(git(ws('a'), 'status', '--porcelain')).toBe('');
    });

    it('aborts a replay: every repo back on its head from before it', async () => {
      const range = await parentRange('parent\n');
      await workspace.prepare();
      await writeFile(join(ws('a'), 'shared.txt'), 'new base\n');
      await workspace.commitStep({ step: 'before' }, 'auto');
      const start = git(ws('a'), 'rev-parse', 'HEAD');
      await workspace.replay(node, { a: range });
      await workspace.abortReplay(node);
      expect(git(ws('a'), 'rev-parse', 'HEAD')).toBe(start);
      expect(git(ws('a'), 'status', '--porcelain')).toBe('');
      expect(workspace.tips()['a']?.sha).toBe(start);
      // Nothing pending any more: a later commit is a normal one.
      expect(await workspace.commitStep(node, 'auto')).toEqual({ ok: true, commits: {} });
    });
  });

  it('restores a rerun\'s branches under its own id at the recorded SHAs and opens the next slice on top', async () => {
    // Make two commits in a so there is a SHA other than main to restore.
    const a = join(root.dir, 'a');
    git(a, 'checkout', '--quiet', '-b', 'scratch');
    await writeFile(join(a, 'one.txt'), '1');
    git(a, 'add', '--all');
    git(a, 'commit', '--quiet', '-m', 'one');
    const one = git(a, 'rev-parse', 'HEAD');
    await writeFile(join(a, 'two.txt'), '2');
    git(a, 'add', '--all');
    git(a, 'commit', '--quiet', '-m', 'two');
    const two = git(a, 'rev-parse', 'HEAD');
    git(a, 'checkout', '--quiet', 'main');
    const bMain = git(join(root.dir, 'b'), 'rev-parse', 'main');

    const refs = await workspace.prepare({
      a: { sha: one, slices: [{ key: '01-model', path: 'build/01-model', sha: two }] },
      b: { sha: bMain, slices: [] },
    });
    const ws = (repo: string) => join(root.dir, 'run/workspace', repo);
    expect(refs['a']).toEqual({ branch: 'limnos/r1/run', sha: one, slices: { '01-model': { branch: 'limnos/r1/01-model', sha: two } } });
    expect(git(ws('a'), 'branch', '--show-current')).toBe('limnos/r1/01-model');
    expect(git(ws('a'), 'rev-parse', 'limnos/r1/run')).toBe(one);
    expect(git(ws('b'), 'branch', '--show-current')).toBe('limnos/r1/run');
    expect(workspace.sliceBranch({ step: 'build', slice: { index: 1, total: 2, id: 'model' } })).toEqual({ branch: 'limnos/r1/01-model', repos: ['a'] });
    expect(events.filter(e => e.type === 'BranchCreated').map(e => e.type === 'BranchCreated' && `${e.repo} ${e.branch} ${e.path ?? '-'}`)).toEqual([
      'a limnos/r1/run -', 'a limnos/r1/01-model build/01-model', 'b limnos/r1/run -',
    ]);

    await workspace.openSlice({ step: 'build', slice: { index: 2, total: 2, id: 'api' } }, undefined);
    expect(git(ws('a'), 'rev-parse', 'HEAD')).toBe(two);
    expect(git(ws('b'), 'rev-parse', 'HEAD')).toBe(bMain);
  });

  it('in scratch mode detaches each worktree at its restored top, makes no branch and removes it all on dispose', async () => {
    const a = join(root.dir, 'a');
    const b = join(root.dir, 'b');
    git(a, 'checkout', '--quiet', '-b', 'side');
    await writeFile(join(a, 'one.txt'), '1');
    git(a, 'add', '--all');
    git(a, 'commit', '--quiet', '-m', 'one');
    const one = git(a, 'rev-parse', 'HEAD');
    git(a, 'checkout', '--quiet', 'main');
    const main = git(a, 'rev-parse', 'main');
    const branches = { a: git(a, 'branch', '--list'), b: git(b, 'branch', '--list') };
    const bus = new EventBus();
    const seen: EngineEvent[] = [];
    bus.subscribe(event => seen.push(event));
    const factory = new RunWorkspaceFactory(gitCli, bus, 'scratch');
    const scratch = factory.create({
      runId: 'r9',
      workspaceDir: join(root.dir, 'scratch/workspace'),
      repos: [
        { name: 'a', path: a, base: 'main', baseSha: main },
        { name: 'b', path: b, base: 'main', baseSha: git(b, 'rev-parse', 'main') },
      ],
      recordRefs: () => Promise.resolve(),
    });

    const refs = await scratch.prepare({ a: { sha: main, slices: [{ key: '01-model', path: 'build/01-model', sha: one }] }, b: { sha: git(b, 'rev-parse', 'main'), slices: [] } });
    const ws = (repo: string) => join(root.dir, 'scratch/workspace', repo);
    expect(git(ws('a'), 'rev-parse', 'HEAD')).toBe(one);
    expect(await gitCli(ws('a')).currentBranch()).toBeUndefined();
    expect(refs['a']?.slices['01-model']).toEqual({ branch: 'limnos/r9/01-model', sha: one });
    expect(scratch.sliceBranch({ step: 'build', slice: { index: 1, total: 2, id: 'model' } })).toEqual({ branch: 'limnos/r9/01-model', repos: ['a'] });
    expect({ a: git(a, 'branch', '--list'), b: git(b, 'branch', '--list') }).toEqual(branches);
    expect(seen).toEqual([]);
    await expect(scratch.openSlice({ step: 'build', slice: { index: 2, total: 2, id: 'api' } }, undefined)).rejects.toThrow('scratch');
    await expect(scratch.commitStep({ step: 'x' }, 'auto')).rejects.toThrow('scratch');

    await factory.dispose();
    expect(git(a, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(git(b, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect({ a: git(a, 'branch', '--list'), b: git(b, 'branch', '--list') }).toEqual(branches);
  });
});
