import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Index } from 'dyffle';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { AnalysisJobs, RETRY_AFTER_MS } from './analysis-jobs.js';
import { sweepTrees } from './dyffle-analysis.js';
import type { ChangeAnalyzer } from './change-analyzer.js';
import { ReviewCache } from './review-cache.js';

class FlakyAnalyzer implements ChangeAnalyzer {
  public calls = 0;
  constructor(private failures: number) {}

  public analyze(): Promise<Index> {
    this.calls += 1;
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.reject(new Error('worktree locked'));
    }
    return Promise.resolve({ kind: 'merged' } as unknown as Index);
  }
}

const REQUEST = { repoDir: '/repo', nodeModulesFrom: [], base: 'b'.repeat(40), head: 'h'.repeat(40) };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limnos-jobs-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('AnalysisJobs', () => {
  it('retries a failed analysis on a later request, after a back-off that doubles', async () => {
    let now = 0;
    const analyzer = new FlakyAnalyzer(2);
    const jobs = new AnalysisJobs(analyzer, new ReviewCache(dir), () => now);
    jobs.checks(REQUEST);
    await jobs.settled(REQUEST);
    expect(jobs.checks(REQUEST)).toEqual({ status: 'failed', message: 'worktree locked' });
    now += RETRY_AFTER_MS - 1;
    expect(jobs.checks(REQUEST).status).toBe('failed');
    expect(analyzer.calls).toBe(1);
    now += 1;
    expect(jobs.checks(REQUEST).status).toBe('indexing');
    await jobs.settled(REQUEST);
    expect(analyzer.calls).toBe(2);
    // The second failure waits twice as long.
    now += RETRY_AFTER_MS;
    expect(jobs.checks(REQUEST).status).toBe('failed');
    now += RETRY_AFTER_MS;
    jobs.checks(REQUEST);
    await jobs.settled(REQUEST);
    expect(jobs.checks(REQUEST)).toEqual({ status: 'ready' });
    expect(analyzer.calls).toBe(3);
  });
});

describe('sweepTrees', () => {
  it('removes the temp trees of dead servers and, on close, this one\'s', async () => {
    for (const name of ['limnos-review-111-a', 'limnos-review-222-b', 'limnos-review-333-c', 'keep-me']) {
      await mkdir(join(dir, name));
    }
    sweepTrees(dir, pid => pid === 222 || pid === 333);
    expect(['limnos-review-111-a', 'limnos-review-222-b', 'limnos-review-333-c', 'keep-me'].map(name => existsSync(join(dir, name)))).toEqual([false, true, true, true]);
    sweepTrees(dir, () => true, 333);
    expect(existsSync(join(dir, 'limnos-review-333-c'))).toBe(false);
    expect(existsSync(join(dir, 'limnos-review-222-b'))).toBe(true);
  });

  it('stops the analyzer and sweeps this server\'s trees on close', async () => {
    let closed = false;
    const analyzer = Object.assign(new FlakyAnalyzer(0), { close: () => {
      closed = true;
      return Promise.resolve();
    } });
    await mkdir(join(dir, `limnos-review-${process.pid}-x`));
    await new AnalysisJobs(analyzer, new ReviewCache(dir), Date.now, dir).close();
    expect(closed).toBe(true);
    expect(existsSync(join(dir, `limnos-review-${process.pid}-x`))).toBe(false);
  });
});
