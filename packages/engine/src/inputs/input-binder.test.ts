import { writeFile } from 'node:fs/promises';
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
});
