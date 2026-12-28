/**
 * @entity pause-request
 * @holds The user's wish to pause a run (`pause-request.json`): when it was asked (`requestedAt`) and, for a pause chosen at launch, its target `after` (the canonical user form `step` or `step:slice`). Without `after` it means: pause before the next node.
 * @invariant A run has at most one pause request; a new plain request replaces a target, and a withdrawal removes either.
 * @invariant A targeted request is written only at run creation, before the run's first event; never by a dry run.
 * @invariant The request lives only in its file: run.json never holds it, and it is removed once the run paused or ended.
 * @dependsOn step-path
 */

/**
 * A pending request to pause a running run (`pause-request.json`). Plain (no `after`): the runner
 * pauses before the next node. Targeted: it pauses once the node `after` names has finished.
 * Written by whichever process asks, read by the one that executes the run.
 */
export interface PauseRequest {
  readonly requestedAt: string;
  /** A pause chosen at launch: the node to pause after, in canonical user form (`build`, `build:03`, `build:auth-api`). */
  readonly after?: string;
}
