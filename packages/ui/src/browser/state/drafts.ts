/**
 * @mechanic review-drafts
 * @responsibility Keep what the user typed in the review but didn't save, so closing a sheet, a tab or the Buddy never throws it away.
 * @hides Where the drafts live (in memory, for as long as the page is open), how one is found again, and that a draft saved while the user typed on stays.
 * @interface commentKey(run id, step-path, output, line, comment id?) and fixKey(run id, subject key, fix id) → the key of a draft; get(key), set(key, value), drop(key, value?) after a save or a removal (with a value, only while the draft still is that value).
 * @rejected Component state: a closed sheet is no longer rendered, so its text went with it.
 */
export class Drafts<T> {
  private readonly kept = new Map<string, T>();

  public get(key: string): T | undefined {
    return this.kept.get(key);
  }

  public set(key: string, value: T): void {
    this.kept.set(key, value);
  }

  /** Forgets a draft. With the `saved` value, only if nothing else was typed since. */
  public drop(key: string, saved?: T): void {
    if (saved === undefined || this.kept.get(key) === saved) {
      this.kept.delete(key);
    }
  }
}

/** A line comment being written, or (with its id) a change to a saved one. */
export function commentKey(runId: string, path: string, output: string | null, line: number, commentId?: string): string {
  return [runId, path, ...commentId === undefined ? ['line', output ?? '', line] : ['comment', commentId]].join('\0');
}

/** A change to a logged fix: fix ids are only unique within their subject. */
export function fixKey(runId: string, subject: string, fixId: string): string {
  return [runId, subject, fixId].join('\0');
}
