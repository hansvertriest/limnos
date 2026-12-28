import type { StepRun } from '@limnos/engine';
import type { GitCommit } from './git-repo.js';

/**
 * Which node of a run made each commit of a PR. A node's `commits[repo]` is where the repo's branch
 * stood after it, and the run's branches are linear, so a node owns the commits after the previous
 * node's tip up to its own. Commits past the last recorded tip belong to the node still running
 * (its commit isn't recorded yet), or to none.
 */
export class StepAttribution {
  private readonly owners = new Map<string, string>();

  constructor(repo: string, nodes: readonly StepRun[], commits: readonly GitCommit[]) {
    const position = new Map(commits.map((commit, index) => [commit.sha, index]));
    let next = 0;
    const ordered = [...nodes].filter(node => node.kind !== 'stack').sort((a, b) => a.order - b.order);
    for (const node of ordered) {
      const tip = node.commits[repo];
      const at = tip === undefined ? undefined : position.get(tip);
      if (at === undefined || at < next) {
        continue;
      }
      for (; next <= at; next++) {
        this.owners.set(commits[next]?.sha ?? '', node.path);
      }
    }
    const running = ordered.find(node => node.status === 'running');
    if (running !== undefined) {
      for (; next < commits.length; next++) {
        this.owners.set(commits[next]?.sha ?? '', running.path);
      }
    }
  }

  /** The node that made a commit; undefined for a commit outside the PR or one no node owns. */
  public stepOf(sha: string): string | undefined {
    return this.owners.get(sha);
  }
}
