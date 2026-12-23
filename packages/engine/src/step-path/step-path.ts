/**
 * @entity step-path
 * @holds The address of one node of a run: a top-level step id, optionally a slice (index or id) and a sub-step id. Has a canonical storage form (`build/02-auth-api/implement`) and a user form for `--from` (`build:03`, `build:auth-api`).
 * @invariant Every event, status file, storage folder and rerun point uses this one address.
 * @invariant Two runs of the same pipeline give the same path to the same node, which is what makes reuse possible.
 */
export interface StepPath {
  readonly step: string;
  readonly slice?: SliceSelector;
  readonly subStep?: string;
}

/**
 * A slice as a user names it: by its 1-based index or by its id.
 * @entity step-path
 */
export type SliceSelector = { readonly index: number } | { readonly id: string };

/**
 * A step-path resolved against a slice list: the slice is known by index and id, so it has a
 * storage form.
 * @entity step-path
 */
export interface NodePath {
  readonly step: string;
  readonly slice?: SlicePosition;
  readonly subStep?: string;
}

/**
 * A slice's place in its list: 1-based index, the list's length and the slice id.
 * @entity step-path
 */
export interface SlicePosition {
  readonly index: number;
  readonly total: number;
  readonly id: string;
}
