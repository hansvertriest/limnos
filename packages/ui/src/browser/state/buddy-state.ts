/**
 * @entity buddy-view-state
 * @holds The browser's state of one PR's Review Buddy: the run and repo, the buddy view as the server streams it (entries, fixes, status, done), whether the stream is connected, the overlay (open or collapsed, chat or fixes tab), the message being typed, the finding the user asked about, the last send error, and the voice slot for step 4.
 * @invariant Changed only by buddy-view-store's reducer.
 * @dependsOn ui-api-contract
 */
import type { BuddyView } from '../../contract/ui-api-contract';

/** What the buddy is doing, as the overlay shows it. `offline`: the stream is down. */
export type BuddyPhase = 'idle' | 'thinking' | 'streaming' | 'error' | 'offline';

/** Voice, for step 4: `off` until then; `listening` and `speaking` take the slot in the header. */
export type BuddyVoice = 'off' | 'listening' | 'speaking';

export interface BuddyState {
  readonly runId: string;
  readonly repo: string;
  /** Null until the first snapshot. */
  readonly view: BuddyView | null;
  readonly connected: boolean;
  /** The overlay is open (else a pill); it opens with the review. */
  readonly open: boolean;
  readonly tab: 'chat' | 'fixes';
  /** The message being typed. */
  readonly compose: string;
  /** A finding the user pressed "ask buddy" on, sent as context with the next message. */
  readonly finding: string | null;
  /** Why the last send, card decision or fix edit failed. */
  readonly failure: string | null;
  readonly voice: BuddyVoice;
}
