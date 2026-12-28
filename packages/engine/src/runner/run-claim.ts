/**
 * @mechanic run-claim
 * @responsibility Let exactly one caller at a time take up a paused run (a resume or a cancel), in this process or across processes, until it has written the run's new status.
 * @hides Two layers: a set of the runs this process is claiming, reserved synchronously before the first await (a double-click, two tabs), and `claim.json` in the run folder, created exclusively (`limnos resume` in a terminal while the UI resumes). Also hides when a left-over claim counts as stale and is taken over: its process on this host is gone, or it is older than `staleMs` (the claim is held for seconds).
 * @interface take(run id) → a Claim { release() } | `held` (someone else is taking the run up) | `no-run`. The in-process reservation happens before `take` returns.
 * @dependsOn run-store, run, engine-config
 * @rejected Re-reading the owner after writing `running` and backing off: both processes may already have touched the worktrees by then. Holding the claim for the whole execution: a running run is already protected by its status, and a claim held that long goes stale whenever its process dies.
 * @invariant A caller acts on a paused run only while it holds the run's claim, and it reads the run's status after taking it.
 */
import type { ProcessTable } from '../config/engine-config.js';
import type { RunClaim } from '../run/run.js';
import type { RunStore } from '../store/run-store.js';

/** The part of run-store the claims use. */
export type ClaimStore = Pick<RunStore, 'createClaim' | 'readClaim' | 'removeClaim'>;

/** How old a claim must be before another process may take it over. */
export const CLAIM_STALE_MS = 5 * 60 * 1000;

/** A held claim on one run. */
export interface Claim {
  /** Gives the claim up; call it once the run's new status is written (or nothing was done). */
  release(): Promise<void>;
}

export type ClaimResult = Claim | 'held' | 'no-run';

export class RunClaims {
  private readonly claiming = new Set<string>();

  constructor(
    private readonly store: ClaimStore,
    private readonly processes: ProcessTable,
    private readonly now: () => Date = () => new Date(),
    private readonly staleMs: number = CLAIM_STALE_MS,
  ) {}

  /** Reserves the run in this process at once (synchronously), then takes its claim file. */
  public take(runId: string): Promise<ClaimResult> {
    if (this.claiming.has(runId)) {
      return Promise.resolve('held');
    }
    this.claiming.add(runId);
    return this.takeFile(runId).then(
      result => {
        if (result !== 'taken') {
          this.claiming.delete(runId);
          return result;
        }
        let released = false;
        return {
          release: async () => {
            if (released) {
              return;
            }
            released = true;
            try {
              await this.store.removeClaim(runId);
            } finally {
              this.claiming.delete(runId);
            }
          },
        };
      },
      (error: unknown) => {
        this.claiming.delete(runId);
        throw error;
      },
    );
  }

  private async takeFile(runId: string): Promise<'taken' | 'held' | 'no-run'> {
    const claim: RunClaim = { ...this.processes.self, claimedAt: this.now().toISOString() };
    const first = await this.store.createClaim(runId, claim);
    if (first !== 'held') {
      return first;
    }
    const current = await this.store.readClaim(runId);
    if (current === undefined || !this.stale(current)) {
      return 'held';
    }
    // A claim left by a process that died while taking the run up: take it over.
    await this.store.removeClaim(runId);
    return this.store.createClaim(runId, claim);
  }

  private stale(claim: RunClaim): boolean {
    if (claim.host === this.processes.self.host && claim.pid !== this.processes.self.pid && !this.processes.isAlive(claim.pid)) {
      return true;
    }
    const at = Date.parse(claim.claimedAt);
    return Number.isNaN(at) || this.now().getTime() - at >= this.staleMs;
  }
}
