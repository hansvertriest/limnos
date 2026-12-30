import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../config/engine-config.js';
import { gitCli } from '../git/git-client.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import { git, tempRoot } from '../testing/temp-repos.js';
import type { TempRoot } from '../testing/temp-repos.js';
import { InputBinder } from './input-binder.js';

let root: TempRoot;
let binder: InputBinder;

const pipeline = {
  inputs: {
    scope: { name: 'scope', type: 'file', required: true },
    note: { name: 'note', type: 'text', required: false, default: 'hello' },
    extra: { name: 'extra', type: 'text', required: false },
    a: { name: 'a', type: 'git', base: 'main' },
    b: { name: 'b', type: 'git', base: 'main', default: 'b' },
  },
} as unknown as Pipeline;

beforeEach(async () => {
  root = await tempRoot();
  await root.repo('a');
  await root.repo('b');
  await writeFile(join(root.dir, 'doc.md'), 'scope');
  binder = new InputBinder(new NodeFileSystem(), gitCli, root.dir);
});

afterEach(async () => {
  await root.remove();
});

describe('InputBinder', () => {
  it('binds file and text inputs, defaults, and repos with their base SHA', async () => {
    const result = await binder.bind(pipeline, { inputs: { scope: 'doc.md' }, repos: { a: 'a' } });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.inputs).toEqual({ scope: { type: 'file', source: join(root.dir, 'doc.md') }, note: { type: 'text', value: 'hello' } });
    expect(result.value.repos).toEqual([
      { name: 'a', path: join(root.dir, 'a'), base: 'main', baseSha: git(join(root.dir, 'a'), 'rev-parse', 'main') },
      { name: 'b', path: join(root.dir, 'b'), base: 'main', baseSha: git(join(root.dir, 'b'), 'rev-parse', 'main') },
    ]);
  });

  it('collects every request error before anything is created', async () => {
    const result = await binder.bind(pipeline, { inputs: { nope: 'x', a: 'y' }, repos: { zed: 'a', note: 'a' } });
    expect(result.ok).toBe(false);
    const errors = result.ok ? [] : result.errors.map(e => [e.code, e.path]);
    expect(errors).toEqual(expect.arrayContaining([
      ['unknown-input', 'inputs.nope'],
      ['unknown-input', 'inputs.a'],
      ['unknown-repo', 'repos.zed'],
      ['unknown-repo', 'repos.note'],
      ['missing-input', 'inputs.scope'],
      ['missing-repo', 'repos.a'],
    ]));
  });

  it('rejects missing files, non-repos, unknown bases and one repo bound twice', async () => {
    git(join(root.dir, 'b'), 'branch', '-m', 'main', 'trunk');
    const result = await binder.bind(pipeline, { inputs: { scope: 'missing.md' }, repos: { a: '.', b: 'b' } });
    const errors = result.ok ? [] : result.errors.map(e => [e.code, e.path]);
    expect(errors).toEqual([['file-not-found', 'inputs.scope'], ['not-a-repo', 'repos.a'], ['unknown-ref', 'repos.b']]);

    const twice = await binder.bind(pipeline, { inputs: { scope: 'doc.md' }, repos: { a: 'a', b: 'a' } });
    expect(twice.ok ? [] : twice.errors.map(e => e.code)).toEqual(['invalid-value']);
  });

  it('rejects a repo and its linked worktree as the same repository', async () => {
    git(join(root.dir, 'a'), 'worktree', 'add', '-b', 'other', join(root.dir, 'a-wt'));
    const result = await binder.bind(pipeline, { inputs: { scope: 'doc.md' }, repos: { a: 'a', b: 'a-wt' } });
    expect(result.ok ? [] : result.errors.map(e => [e.code, e.path])).toEqual([['invalid-value', 'repos.b']]);
  });

  describe('base overrides', () => {
    const repoA = () => join(root.dir, 'a');

    it('applies the pipeline base without an override, and with an empty one', async () => {
      for (const bases of [undefined, { a: '' }, { a: '   ' }]) {
        const result = await binder.bind(pipeline, { inputs: { scope: 'doc.md' }, repos: { a: 'a' }, ...bases !== undefined ? { bases } : {} });
        expect(result.ok ? result.value.repos[0] : undefined).toMatchObject({ name: 'a', base: 'main', baseSha: git(repoA(), 'rev-parse', 'main') });
      }
    });

    it('starts from a local branch, a remote-tracking branch or a SHA, recorded as given', async () => {
      git(repoA(), 'checkout', '--quiet', '-b', 'feature-x');
      git(repoA(), 'commit', '--quiet', '--allow-empty', '-m', 'feature');
      git(repoA(), 'checkout', '--quiet', 'main');
      const remote = await root.repo('remote');
      git(remote, 'commit', '--quiet', '--allow-empty', '-m', 'on the remote');
      git(repoA(), 'remote', 'add', 'origin', remote);
      git(repoA(), 'fetch', '--quiet', 'origin');
      const sha = git(repoA(), 'rev-parse', 'feature-x~1');
      const cases: [string, string][] = [
        ['feature-x', git(repoA(), 'rev-parse', 'feature-x')],
        ['origin/main', git(repoA(), 'rev-parse', 'origin/main')],
        [sha.slice(0, 10), sha],
      ];
      for (const [ref, expected] of cases) {
        const result = await binder.bind(pipeline, { inputs: { scope: 'doc.md' }, repos: { a: 'a' }, bases: { a: ` ${ref} ` } });
        expect(result.ok ? result.value.repos[0] : result.errors).toMatchObject({ base: ref, baseSha: expected });
      }
    });

    it('rejects an unknown ref on bases.<name>, naming the ref and the repo', async () => {
      const result = await binder.bind(pipeline, { inputs: { scope: 'doc.md' }, repos: { a: 'a' }, bases: { a: 'no-such-branch' } });
      expect(result.ok).toBe(false);
      const errors = result.ok ? [] : result.errors;
      expect(errors.map(e => [e.code, e.path])).toEqual([['unknown-ref', 'bases.a']]);
      expect(errors[0]?.message).toContain('no-such-branch');
      expect(errors[0]?.message).toContain('`a`');
    });

    it('rejects an override for a name that is not a git input', async () => {
      const result = await binder.bind(pipeline, { inputs: { scope: 'doc.md' }, repos: { a: 'a' }, bases: { note: 'main', zed: 'main' } });
      expect(result.ok ? [] : result.errors.map(e => [e.code, e.path])).toEqual([['unknown-repo', 'bases.note'], ['unknown-repo', 'bases.zed']]);
    });
  });

  describe('branches', () => {
    it('lists the branches of a repo with its current branch, and gives the top level for a subfolder', async () => {
      git(join(root.dir, 'a'), 'branch', 'feature-x');
      for (const path of ['a', join(root.dir, 'a')]) {
        const result = await binder.branches(path);
        expect(result.ok ? result.value : result.errors).toMatchObject({ path: join(root.dir, 'a'), current: 'main', remote: [] });
        expect(result.ok ? [...result.value.local].sort() : []).toEqual(['feature-x', 'main']);
      }
      const sub = join(root.dir, 'a', 'nested');
      git(join(root.dir, 'a'), 'checkout', '--quiet', '--detach');
      await mkdir(sub);
      const nested = await binder.branches(sub);
      expect(nested.ok ? nested.value.path : undefined).toBe(join(root.dir, 'a'));
      expect(nested.ok ? nested.value.current : 'x').toBeUndefined();
    });

    it('answers not-a-repo on path for a folder outside a repo, or a missing one', async () => {
      for (const path of ['.', 'missing']) {
        const result = await binder.branches(path);
        expect(result.ok ? [] : result.errors.map(e => [e.code, e.path])).toEqual([['not-a-repo', 'path']]);
      }
    });
  });
});
