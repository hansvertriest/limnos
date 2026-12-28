// The worker analyzer runs the compiled worker, so this test needs `npm run build` first; it is
// skipped when running from a fresh checkout. The inline analyzer is covered by review-service.test.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReviewProgress } from '../../contract/ui-api-contract.js';
import type { ChangeAnalyzer } from './change-analyzer.js';
import { ReviewCache } from './review-cache.js';

const built = fileURLToPath(new URL('../../../dist/server/review/change-analyzer.js', import.meta.url));

let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'limnos-worker-')));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: join(dir, 'repo'), encoding: 'utf8' }).trim();
}

describe('the worker analyzer', () => {
  it.skipIf(!existsSync(built))('analyses a PR in a worker thread, reporting progress, and leaves no worktree behind', async () => {
    const repo = join(dir, 'repo');
    await mkdir(join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: repo });
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    await writeFile(join(repo, 'src/a.ts'), 'export function a(): number {\n  return 1;\n}\n');
    git('add', '--all');
    git('commit', '--quiet', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    await writeFile(join(repo, 'src/a.ts'), 'export function a(x: number): number {\n  return x;\n}\n');
    git('commit', '--quiet', '-am', 'change');
    const head = git('rev-parse', 'HEAD');

    const module = await import(built) as { WorkerChangeAnalyzer: new () => ChangeAnalyzer };
    const progress: ReviewProgress[] = [];
    const index = await new module.WorkerChangeAnalyzer().analyze({ repoDir: repo, nodeModulesFrom: [], base, head, cacheDir: join(dir, 'cache') }, p => progress.push(p));
    expect(index.kind).toBe('merged');
    expect(index.checks?.signatureChanges.map(change => change.id)).toEqual(['src/a.ts#a']);
    expect(progress.map(p => p.phase)).toEqual(expect.arrayContaining(['base', 'change']));
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(existsSync(new ReviewCache(join(dir, 'cache')).changePath(base, head))).toBe(true);
  });
});
