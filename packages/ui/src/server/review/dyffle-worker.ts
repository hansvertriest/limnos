// The worker-thread entry of WorkerChangeAnalyzer: runs one dyffle analysis off the main thread,
// because dyffle's indexing is synchronous and would stall the server (and its SSE streams).
import { parentPort, workerData } from 'node:worker_threads';
import { analyzeChange } from './dyffle-analysis.js';
import type { AnalysisRequest } from './dyffle-analysis.js';
import type { WorkerMessage } from './change-analyzer.js';

const port = parentPort;
if (port !== null) {
  const post = (message: WorkerMessage): void => port.postMessage(message);
  try {
    const index = analyzeChange(workerData as AnalysisRequest, progress => post({ type: 'progress', progress }));
    post({ type: 'done', index });
  } catch (error) {
    post({ type: 'failed', message: error instanceof Error ? error.message : String(error) });
  }
}
