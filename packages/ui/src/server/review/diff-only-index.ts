import { SCHEMA_VERSION } from 'dyffle';
import type { DiffFile, Index } from 'dyffle';
import { DYFFLE_VERSION } from './review-cache.js';

/** What a diff-only index says about its PR. */
export interface DiffOnlyFacts {
  readonly title: string;
  readonly baseRef: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly root: string;
}

/**
 * A merged dyffle index with the PR's diff and nothing indexed (Builder): every changed file is an
 * unindexed one, as dyffle lists a file it could not analyse. dyffle's diff view shows these files'
 * diffs, so a PR opens in it while its analysis runs, after the analysis failed, or in a project
 * dyffle doesn't support; there are no symbols or map, and its checks are empty (dyffle's diff view
 * refuses a merged index without checks).
 */
export function diffOnlyIndex(diff: readonly DiffFile[], facts: DiffOnlyFacts, now: Date = new Date()): Index {
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: 'merged',
    tool: { name: 'dyffle', version: DYFFLE_VERSION },
    generatedAt: now.toISOString(),
    root: facts.root,
    commit: facts.headCommit,
    modules: [],
    files: [],
    nodes: [],
    pr: {
      title: facts.title,
      baseRef: facts.baseRef,
      baseCommit: facts.baseCommit,
      headCommit: facts.headCommit,
      changedFiles: diff.map(file => file.path),
      deletedFiles: diff.filter(file => file.status === 'removed').map(file => file.path),
      renamedFiles: diff.flatMap(file => (file.status === 'renamed' && file.oldPath !== undefined ? [{ from: file.oldPath, to: file.path }] : [])),
      deletedSymbols: [],
      renamedSymbols: {},
      unindexedFiles: diff.map(file => ({
        path: file.path,
        ...file.oldPath !== undefined ? { oldPath: file.oldPath } : {},
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        hunks: file.hunks,
      })),
    },
    checks: {
      danglingReferences: [],
      signatureChanges: [],
      newModuleDependencies: [],
      removedModuleDependencies: [],
      newCycles: [],
      cycles: [],
      newFileCycles: [],
      fileCycles: [],
      affectedRoutes: [],
      tests: [],
      untested: [],
      summary: {
        filesChanged: diff.length,
        additions: diff.reduce((sum, file) => sum + file.additions, 0),
        deletions: diff.reduce((sum, file) => sum + file.deletions, 0),
        symbols: { added: 0, modified: 0, removed: 0 },
        changedModules: [],
        affectedModules: [],
      },
    },
  };
}
