/**
 * @entity buddy-view-state
 * @holds The browser's state of one review subject's Review Buddy: the run and the subject, the buddy view as the server streams it (entries, fixes, status, done), whether the stream is connected, the overlay (open or collapsed, chat or fixes tab), the message being typed, what the user asked about (a finding, or an output line or comment), and the last send error. Voice is its own state (voice-state).
 * @invariant Changed only by buddy-view-store's reducer.
 * @dependsOn ui-api-contract, review-subject
 */
import type { BuddyContext, BuddyView } from '../../contract/ui-api-contract';

/** What the buddy is doing, as the overlay shows it. `offline`: the stream is down. */
export type BuddyPhase = 'idle' | 'thinking' | 'streaming' | 'error' | 'offline';

export interface BuddyState {
  readonly runId: string;
  /** The review subject's key: a PR's id (`<repo>`, `<repo>:<n>`) or a step's `~steps/<path>`. */
  readonly subject: string;
  /** Null until the first snapshot. */
  readonly view: BuddyView | null;
  readonly connected: boolean;
  /** The overlay is open (else a pill); it opens with the review. */
  readonly open: boolean;
  readonly tab: 'chat' | 'fixes';
  /** The message being typed. */
  readonly compose: string;
  /**
   * What the user pressed "ask buddy" on, sent as context with the next message: a finding of a PR,
   * or an output of a step, a line of it or one of its comments.
   */
  readonly about: BuddyContext | null;
  /** Why the last send, card decision or fix edit failed. */
  readonly failure: string | null;
}
