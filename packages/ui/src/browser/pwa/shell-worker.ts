/** The part of `navigator.serviceWorker` the registration uses. */
export interface WorkerContainer {
  register(url: string, options: { readonly scope: string }): Promise<unknown>;
}

/** Where the app runs: whether it is a secure context, and its service worker container if any. */
export interface WorkerHost {
  readonly isSecureContext: boolean;
  readonly serviceWorker: WorkerContainer | undefined;
}

/**
 * Registers the offline shell's service worker (`/sw.js`, root scope). Only in a secure context
 * (localhost counts): over plain http on the LAN (`limnos ui --host`) the browser has no service
 * workers, so it does nothing. A failed registration is swallowed: the app works without it.
 * @mechanic offline-shell
 */
export class ShellWorker {
  constructor(private readonly host: WorkerHost) {}

  /** Whether the worker was registered. Never throws. */
  public async register(): Promise<boolean> {
    const container = this.host.serviceWorker;
    if (!this.host.isSecureContext || container === undefined) {
      return false;
    }
    try {
      await container.register('/sw.js', { scope: '/' });
      return true;
    } catch {
      return false;
    }
  }
}
