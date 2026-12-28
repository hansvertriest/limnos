import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { Index } from 'dyffle';
import type { ReviewProgress } from '../../contract/ui-api-contract.js';
import { analyzeChange } from './dyffle-analysis.js';
import type { AnalysisRequest, ProgressListener } from './dyffle-analysis.js';

/** Runs a dyffle analysis of a PR (Strategy: in a worker thread, or inline). */
export interface ChangeAnalyzer {
  analyze(request: AnalysisRequest, onProgress: ProgressListener): Promise<Index>;
  /** Stops what runs (the worker threads); an analysis it stops fails. */
  close?(): Promise<void>;
}

/** What the worker posts back. */
export type WorkerMessage =
  | { readonly type: 'progress'; readonly progress: ReviewProgress }
  | { readonly type: 'done'; readonly index: Index }
  | { readonly type: 'failed'; readonly message: string };

/** The compiled worker next to this module (absent when running from source, as in tests). */
const WORKER_URL = new URL('./dyffle-worker.js', import.meta.url);

/** Each analysis in a fresh worker thread, so the server's event loop never blocks on indexing. */
export class WorkerChangeAnalyzer implements ChangeAnalyzer {
  private readonly workers = new Set<Worker>();

  public async close(): Promise<void> {
    const all = [...this.workers];
    this.workers.clear();
    await Promise.all(all.map(worker => worker.terminate()));
  }

  public analyze(request: AnalysisRequest, onProgress: ProgressListener): Promise<Index> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(WORKER_URL, { workerData: request });
      this.workers.add(worker);
      let settled = false;
      worker.on('message', (message: WorkerMessage) => {
        if (message.type === 'progress') {
          onProgress(message.progress);
        } else {
          settled = true;
          if (message.type === 'done') {
            resolve(message.index);
          } else {
            reject(new Error(message.message));
          }
        }
      });
      worker.on('error', (error: unknown) => {
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      });
      worker.on('exit', code => {
        this.workers.delete(worker);
        if (!settled) {
          reject(new Error(`the dyffle worker stopped (exit code ${code})`));
        }
      });
    });
  }
}

/** On the calling thread: for tests and for running from source, where there is no compiled worker. */
export class InlineChangeAnalyzer implements ChangeAnalyzer {
  public async analyze(request: AnalysisRequest, onProgress: ProgressListener): Promise<Index> {
    await new Promise(resolve => setImmediate(resolve));
    return analyzeChange(request, onProgress);
  }
}

/** The worker when it is built, else inline (Factory). */
export function defaultChangeAnalyzer(): ChangeAnalyzer {
  return existsSync(fileURLToPath(WORKER_URL)) ? new WorkerChangeAnalyzer() : new InlineChangeAnalyzer();
}
