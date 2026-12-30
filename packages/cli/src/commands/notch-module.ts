/** The notch shell as the launcher hands it back: settles `exited` when it's gone, `stop()` ends it. */
export interface NotchShellHandle {
  readonly exited: Promise<{ readonly code: number | null; readonly signal: string | null }>;
  stop(): Promise<void>;
}

/**
 * The part of `@limnos/notch` the CLI uses; declared here so the CLI never imports the notch's
 * types or code at build time (rule r6), like UiModule for `@limnos/ui`.
 */
export interface NotchModule {
  /** The folder that holds `notch.html`, for `startUiServer({ extraStaticDirs })`. */
  readonly staticDir: string;
  /** Why no notch shell can be launched on this machine, or undefined when one can. */
  shellProblem(): string | undefined;
  launchShell(serverUrl: string): { readonly ok: true; readonly shell: NotchShellHandle } | { readonly ok: false; readonly reason: string };
}

/** Loads `@limnos/notch` only when a notch command runs; the specifier is a value so the build never resolves it. */
const NOTCH_PACKAGE: string = '@limnos/notch';
export const loadNotch = async (): Promise<NotchModule> => await import(NOTCH_PACKAGE) as NotchModule;

/** Loads the notch package and checks this machine can show it; the reason in a line when not. */
export async function prepareNotch(load: () => Promise<NotchModule>): Promise<{ readonly ok: true; readonly notch: NotchModule } | { readonly ok: false; readonly reason: string }> {
  let notch: NotchModule;
  try {
    notch = await load();
  } catch (error) {
    return { ok: false, reason: `the notch package (@limnos/notch) is not available (${error instanceof Error ? error.message : String(error)}); install it and run \`npm run build\`` };
  }
  const problem = notch.shellProblem();
  return problem === undefined ? { ok: true, notch } : { ok: false, reason: problem };
}

/** How the shell ended, for the line a command prints when it quits on its own. */
export function describeExit(exit: { readonly code: number | null; readonly signal: string | null }): string {
  return exit.signal !== null ? `signal ${exit.signal}` : `exit ${exit.code ?? '?'}`;
}
