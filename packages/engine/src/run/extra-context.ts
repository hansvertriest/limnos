/**
 * @entity extra-context
 * @holds The user's additional context of a run, as an ordered list of entries: kind (text or file), the run that added it, for text the note, for a file its source path and its copy in the run's `extra-context/` folder. A rerun's list is its parent's entries (inherited) followed by its own new ones.
 * @invariant Stored with the run and never changed after the run starts.
 * @invariant Reaches an agent only as labelled paths, never inlined (same rule as all context).
 * @invariant Only nodes that run again receive it; reused nodes never do.
 */

/**
 * One entry as stored in `run.json`. `path` is the entry's file in the run's `extra-context/`
 * folder: a text's `note.md`, a file's copy.
 */
export type ExtraContextEntry =
  | {
    readonly kind: 'text';
    /** The id of the run that added the entry. */
    readonly addedBy: string;
    readonly note: string;
    readonly path: string;
  }
  | {
    readonly kind: 'file';
    readonly addedBy: string;
    /** Where the file first came from (absolute). */
    readonly source: string;
    readonly path: string;
  };

/**
 * An entry before it is copied into a run: a text, or a file to copy (`from`) with its original
 * source. An inherited file is copied from the parent's copy but keeps its first source. A new
 * entry has no `addedBy` yet: it is the run being created, whose id is known only then.
 * @entity extra-context
 */
export type BoundExtraContext =
  | { readonly kind: 'text'; readonly addedBy?: string; readonly note: string }
  | { readonly kind: 'file'; readonly addedBy?: string; readonly source: string; readonly from: string };

/**
 * An entry with its content, as a client reads it.
 * @entity extra-context
 */
export interface ExtraContextItem {
  readonly entry: ExtraContextEntry;
  /** The note, or the file copy's text; undefined if the copy can't be read. */
  readonly text?: string;
}

