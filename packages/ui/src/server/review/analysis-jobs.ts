import type { Index } from 'dyffle';
import type { ReviewChecks } from '../../contract/ui-api-contract.js';
import type { ChangeAnalyzer } from './change-analyzer.js';
import { sweepTrees } from './dyffle-analysis.js';
import type { AnalysisRequest } from './dyffle-analysis.js';
import type { ReviewCache } from './review-cache.js';

/** Finished analyses kept in memory; older ones are read back from the cache when asked for. */
const KEEP_IN_MEMORY = 6;
/** A failed analysis is tried again on the next request after this long, doubling per failure up to {@link MAX_RETRY_MS}. */
export const RETRY_AFTER_MS = 10_000;
const MAX_RETRY_MS = 5 * 60_000;

interface Job {
  checks: ReviewChecks;
  readonly done: Promise<void>;
  /** When it failed, and how many times in a row. */
  failedAt?: number;
  failures: number;
}

/**
 * The background dyffle analyses of PRs, one at a time (indexing is CPU heavy), keyed by repo and
 * commits. Asking for a PR's state starts its analysis when there is none; the answer is at once:
 * `indexing` with progress, `ready`, or `failed` with the reason. A failed one (a transient git lock,
 * node_modules not installed yet) is started again by a request after a short back-off, which
 * doubles with each failure in a row.
 */
export class AnalysisJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly results = new Map<string, Index>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly analyzer: ChangeAnalyzer,
    private readonly cache: ReviewCache,
    private readonly clock: () => number = Date.now,
    /** Where dyffle's temp worktrees go; see {@link AnalysisRequest.workDir}. */
    private readonly workDir?: string,
  ) {}

  /** Stops the running analysis (its worker) and removes this server's temp trees. */
  public async close(): Promise<void> {
    await this.analyzer.close?.();
    if (this.workDir !== undefined) {
      sweepTrees(this.workDir, undefined, process.pid);
    }
  }

  /** The analysis state of a PR, starting it if needed. */
  public checks(request: Omit<AnalysisRequest, 'cacheDir'>): ReviewChecks {
    const key = keyOf(request);
    const job = this.jobs.get(key);
    if (job?.failedAt !== undefined && this.clock() - job.failedAt >= Math.min(RETRY_AFTER_MS * 2 ** (job.failures - 1), MAX_RETRY_MS)) {
      return this.start(key, request, job.failures).checks;
    }
    if (job !== undefined) {
      return job.checks;
    }
    if (this.cache.hasChange(request.base, request.head)) {
      return { status: 'ready' };
    }
    return this.start(key, request).checks;
  }

  /** The merged index of a ready PR; undefined while it isn't. */
  public async result(request: Omit<AnalysisRequest, 'cacheDir'>): Promise<Index | undefined> {
    const key = keyOf(request);
    const kept = this.results.get(key);
    if (kept !== undefined) {
      return kept;
    }
    const index = await this.cache.read(this.cache.changePath(request.base, request.head));
    if (index !== undefined) {
      this.keep(key, index);
    }
    return index;
  }

  /** Resolves when the PR's analysis (if one was started) has ended; for tests and callers that can wait. */
  public async settled(request: Omit<AnalysisRequest, 'cacheDir'>): Promise<void> {
    await this.jobs.get(keyOf(request))?.done;
  }

  private start(key: string, request: Omit<AnalysisRequest, 'cacheDir'>, failures = 0): Job {
    const full: AnalysisRequest = { ...request, cacheDir: this.cache.dir, ...this.workDir !== undefined ? { workDir: this.workDir } : {} };
    const job: Job = {
      failures,
      checks: { status: 'indexing', progress: { phase: 'queued' } },
      done: this.queue.then(async () => {
        job.checks = { status: 'indexing', progress: { phase: 'base' } };
        try {
          const index = await this.analyzer.analyze(full, progress => {
            job.checks = { status: 'indexing', progress };
          });
          this.keep(key, index);
          job.checks = { status: 'ready' };
        } catch (error) {
          job.checks = { status: 'failed', message: error instanceof Error ? error.message : String(error) };
          job.failedAt = this.clock();
          job.failures = failures + 1;
        }
      }),
    };
    this.queue = job.done;
    this.jobs.set(key, job);
    return job;
  }

  private keep(key: string, index: Index): void {
    this.results.delete(key);
    this.results.set(key, index);
    for (const old of this.results.keys()) {
      if (this.results.size <= KEEP_IN_MEMORY) {
        break;
      }
      this.results.delete(old);
    }
  }
}

function keyOf(request: Omit<AnalysisRequest, 'cacheDir'>): string {
  return `${request.repoDir}\0${request.base}\0${request.head}`;
}
