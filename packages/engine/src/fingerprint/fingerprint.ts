/**
 * @entity fingerprint
 * @holds A hash of what determines a step's result: its definition, the contents of its instructions and resolved context files, the repo context of its repos, the input values it reads, the extra context it received, and for a patched node the basis it patched (the parent node's fingerprint and SHAs); plus the per-component hashes (definition, settings, instructions, context, repoContext, inputs, extraContext, basis), so a warning can say what changed.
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
 * defaults and env applied), its instructions file, its declared context files, the repo context
 * of its repos (empty for a node that got none), the inputs it reads and
 * the user's extra context it received (empty for a node that got none), and for a patched node
 * the basis it patched (empty otherwise).
 * @entity fingerprint
 */
export type FingerprintComponent = 'definition' | 'settings' | 'instructions' | 'context' | 'repoContext' | 'inputs' | 'extraContext' | 'basis';

/** @entity fingerprint */
export const FINGERPRINT_COMPONENTS: readonly FingerprintComponent[] = ['definition', 'settings', 'instructions', 'context', 'repoContext', 'inputs', 'extraContext', 'basis'];
