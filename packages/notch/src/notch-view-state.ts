/**
 * @entity notch-view-state
 * @holds What the MacBook notch shows at one moment: online and the activity (cold, dormant, smoulder (banked), erupt); the runs in the fire (at most 3), each with its scoping doc's name (absent without one), pipeline, mode, owned, its top-level steps and their status, the current stack's slices, progress, elapsed time, cost, commit count and newest short SHA, warning count and message count; the overflow count (+n); the ticker (the newest agent message, its run's doc name and pipeline and its time, or why there is none); the recent ended runs, each with its doc name and pipeline; today's cost; the FORGED / CRACKED banner of a run that just ended; and the ignites: the runs that just went into the fire after the notch connected, each with its doc name, pipeline, start and the age of its flare (queued back to back).
 * @invariant At most 3 runs; the rest are counted in `overflow`.
 * @invariant `progress` stays within 0..1 and never drops while a run is in the fire, also when a stack expands its slices.
 * @invariant A banner lasts a few seconds after its run ended, then the run leaves the fire.
 * @invariant Offline means the activity is cold.
 * @invariant A run ignites once, only when it started after the notch saw its first run list; a run that was already in the fire never does.
 * @invariant Ignites are oldest first, and a queued one starts 60 % of a flare after the one before it.
 * @dependsOn ui-api-contract, eruption-rhythm
 */
import type { EruptionActivity, RerunMode } from '@limnos/ui/browser-kit';

/** How busy the forge is, as on the homepage: `smoulder` is the notch's banked fire. */
export type NotchActivity = EruptionActivity;

/** A step as the notch draws it: a vent or a stratum. `done` is set obsidian, `reused` grey basalt. */
export type NotchStepStatus = 'pending' | 'running' | 'done' | 'reused' | 'failed' | 'skipped';

export interface NotchStep {
  readonly label: string;
  readonly status: NotchStepStatus;
}

/** One slice of the stack a run is in: a lava tube. */
export interface NotchSlice {
  /** The slice key, e.g. `02-auth-api`. */
  readonly label: string;
  readonly status: Exclude<NotchStepStatus, 'skipped'>;
}

export interface NotchStack {
  /** The stack step's label. */
  readonly step: string;
  readonly slices: readonly NotchSlice[];
  /** Index of the running slice, or of the next one; -1 when none. */
  readonly current: number;
}

/** A run's scoping doc name as the user wrote it (`checkout-v2`); null without one, and the pipeline names the run. */
export type NotchDoc = string | null;

export interface NotchRun {
  readonly id: string;
  readonly doc: NotchDoc;
  readonly pipeline: string;
  readonly status: 'running' | 'paused' | 'succeeded' | 'failed';
  /** The stamp of a rerun; null for a fresh run. */
  readonly mode: RerunMode | null;
  /** Whether this server started it; a foreign run brings no agent messages. */
  readonly owned: boolean;
  /** Top-level steps in run order. */
  readonly steps: readonly NotchStep[];
  /** Index of the step it is on (running, failed or next); steps.length when all are done. */
  readonly current: number;
  /** The stack the current step expands into, once it has slices. */
  readonly stack: NotchStack | null;
  /** 0..1. */
  readonly progress: number;
  readonly elapsedMs: number;
  readonly costUsd: number;
  readonly commits: number;
  /** The newest commit's short SHA, or null before the first commit. */
  readonly sha: string | null;
  readonly warnings: number;
  /** Agent messages seen since the notch began following it (rises make the lava bubble). */
  readonly messages: number;
  /** A failed run's error. */
  readonly error: string | null;
}

/** The newest agent message of the runs in the fire, or why the ticker has none. */
export type NotchTicker =
  | { readonly kind: 'message'; readonly runId: string; readonly doc: NotchDoc; readonly pipeline: string; readonly text: string; readonly ageMs: number }
  /** Every run in the fire was started elsewhere (the terminal): no agent messages reach this server. */
  | { readonly kind: 'foreign' }
  /** Runs that may speak, but nothing said yet. */
  | { readonly kind: 'waiting' }
  /** No run in the fire. */
  | { readonly kind: 'idle' };

export interface NotchRecent {
  readonly id: string;
  readonly doc: NotchDoc;
  readonly pipeline: string;
  readonly ok: boolean;
  readonly costUsd: number;
  readonly durationMs: number;
  /** How long ago it ended. */
  readonly agoMs: number;
}

/** A run that just ended: FORGED or CRACKED. */
export interface NotchBanner {
  readonly kind: 'forged' | 'cracked';
  readonly run: NotchRun;
  /** A cracked run's failed step label. */
  readonly failedAt: string | null;
  readonly ageMs: number;
}

/** A run that just went into the fire: the run-start flare (IGNITED). */
export interface NotchIgnite {
  readonly runId: string;
  readonly doc: NotchDoc;
  readonly pipeline: string;
  /** The run's own start (ISO). */
  readonly startedAt: string;
  /** Time since its flare started; negative while it waits for the flare before it. */
  readonly ageMs: number;
  /** Queued behind another flare: it skips its wind-up. */
  readonly queued: boolean;
}

export interface NotchViewState {
  readonly online: boolean;
  readonly activity: NotchActivity;
  /** At most 3, newest first. */
  readonly runs: readonly NotchRun[];
  /** Runs in the fire beyond the 3 shown. */
  readonly overflow: number;
  readonly ticker: NotchTicker;
  /** Ended runs, newest first, at most 8. */
  readonly recent: readonly NotchRecent[];
  readonly todayCostUsd: number;
  readonly banner: NotchBanner | null;
  /** The flares playing or queued, oldest first. */
  readonly ignites: readonly NotchIgnite[];
}

/** The fields that only say how much time went by: they change on every projection. */
const CLOCK_FIELDS: ReadonlySet<string> = new Set(['elapsedMs', 'ageMs', 'agoMs']);

/**
 * A key of what the notch shows, without the clock fields: equal keys mean the same still frame.
 * Reduced motion redraws only when it changes, not on every projection.
 */
export function notchStillKey(state: NotchViewState): string {
  return JSON.stringify(state, (key, value: unknown) => (CLOCK_FIELDS.has(key) ? undefined : value));
}
