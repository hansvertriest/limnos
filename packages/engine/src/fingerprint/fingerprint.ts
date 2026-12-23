/**
 * @entity fingerprint
 * @holds A hash of what determines a step's result: its definition, the contents of its instructions and resolved context files, and the input values it reads; plus the per-component hashes, so a warning can say what changed.
 * @invariant Deterministic: the same definition, files and inputs give the same fingerprint on any machine.
 * @invariant Paths count relative to the run folder, so the same step in two runs (or on two machines) compares equal.
 */
export interface Fingerprint {
  /** sha256 over every component hash. */
  readonly hash: string;
  /** sha256 per component. */
  readonly components: Readonly<Record<FingerprintComponent, string>>;
}

/**
 * What a fingerprint is made of: the step as written, the settings it ends up with (pipeline
 * defaults and env applied), its instructions file, its context files and the inputs it reads.
 * @entity fingerprint
 */
export type FingerprintComponent = 'definition' | 'settings' | 'instructions' | 'context' | 'inputs';

/** @entity fingerprint */
export const FINGERPRINT_COMPONENTS: readonly FingerprintComponent[] = ['definition', 'settings', 'instructions', 'context', 'inputs'];
