import type { GitCommit, GitReader } from './git-repo.js';
import type { StepAttribution } from './step-attribution.js';

/** A changed file as far as attribution cares: where it is on each side. */
export interface AttributedFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: 'added' | 'modified' | 'removed' | 'renamed';
  readonly binary: boolean;
}

/** The lines of one changed file, each tied to the node whose commit made it. */
export interface FileLines {
  /** The node that added or last changed head-side line `n`. */
  added(n: number): string | undefined;
  /** The node that removed base-side line `o`. */
  removed(o: number): string | undefined;
  /** Every node that touched the file, unordered. */
  readonly steps: ReadonlySet<string>;
}

/**
 * Ties diff lines to nodes through git blame (Strategy over GitReader): `blame` at head for added
 * lines, `blame --reverse` for removed ones. Reverse blame names the last commit that still had a
 * line, so the line's remover is the commit after it on the (linear) PR. Against a base that is not
 * in the head's history (a parent run's tip, compared as two trees), reverse blame has no path from
 * the base to the head, so removed lines stay unattributed.
 */
export class LineAttribution {
  /** Each commit's successor; the base commit's is the PR's first commit. */
  private readonly successor = new Map<string, string>();

  constructor(
    private readonly git: GitReader,
    private readonly base: string,
    private readonly head: string,
    private readonly commits: readonly GitCommit[],
    private readonly steps: StepAttribution,
    /** Whether `base` is in `head`'s history, which reverse blame needs. */
    private readonly baseIsAncestor = true,
  ) {
    let previous = base;
    for (const commit of commits) {
      this.successor.set(previous, commit.sha);
      previous = commit.sha;
    }
  }

  public async of(file: AttributedFile): Promise<FileLines> {
    const added = new Map<number, string>();
    const removed = new Map<number, string>();
    const touched = new Set<string>();
    if (!file.binary && this.commits.length > 0) {
      if (file.status !== 'removed') {
        for (const [line, sha] of await this.safely(() => this.git.blame(this.head, file.path))) {
          const step = this.steps.stepOf(sha);
          if (step !== undefined) {
            added.set(line, step);
          }
        }
      }
      if (file.status !== 'added' && this.baseIsAncestor) {
        for (const [line, sha] of await this.safely(() => this.git.reverseBlame(this.base, this.head, file.oldPath ?? file.path))) {
          const remover = this.successor.get(sha);
          const step = remover === undefined ? undefined : this.steps.stepOf(remover);
          if (step !== undefined) {
            removed.set(line, step);
          }
        }
      }
    }
    for (const step of [...added.values(), ...removed.values()]) {
      touched.add(step);
    }
    return { added: n => added.get(n), removed: o => removed.get(o), steps: touched };
  }

  /** A blame that fails (an odd path, a submodule) leaves those lines unattributed. */
  private async safely(blame: () => Promise<Map<number, string>>): Promise<Map<number, string>> {
    try {
      return await blame();
    } catch {
      return new Map();
    }
  }
}
