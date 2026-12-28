/** @mechanic buddy-view-store */
import type { BuddyContext, BuddyEntry, BuddyFrame, BuddyView, ReviewFix } from '../../contract/ui-api-contract';
import type { ReviewContext } from './review-reducer';
import type { BuddyPhase, BuddyState } from './buddy-state';

export type BuddyAction =
  | { readonly type: 'frame'; readonly frame: BuddyFrame }
  | { readonly type: 'view'; readonly view: BuddyView }
  | { readonly type: 'connected'; readonly on: boolean }
  | { readonly type: 'open'; readonly on: boolean }
  | { readonly type: 'tab'; readonly tab: BuddyState['tab'] }
  | { readonly type: 'compose'; readonly text: string }
  | { readonly type: 'ask'; readonly finding: string | null }
  | { readonly type: 'sent' }
  | { readonly type: 'failed'; readonly message: string }
  | { readonly type: 'dismiss' };

/** Folds stream frames and overlay actions into buddy-view-state (a Reducer: state in, new state out). */
export class BuddyReducer {
  public initial(runId: string, repo: string, open = true): BuddyState {
    return { runId, repo, view: null, connected: false, open, tab: 'chat', compose: '', finding: null, failure: null };
  }

  public reduce(state: BuddyState, action: BuddyAction): BuddyState {
    switch (action.type) {
      case 'frame':
        return { ...state, connected: true, view: applyFrame(state.view, action.frame, state) };
      case 'view':
        return { ...state, view: action.view };
      case 'connected':
        return { ...state, connected: action.on };
      case 'open':
        return { ...state, open: action.on };
      case 'tab':
        return { ...state, tab: action.tab, open: true };
      case 'compose':
        return { ...state, compose: action.text };
      case 'ask':
        return { ...state, open: true, tab: 'chat', finding: action.finding };
      case 'sent':
        return { ...state, compose: '', finding: null, failure: null };
      case 'failed':
        return { ...state, failure: action.message };
      case 'dismiss':
        return { ...state, failure: null };
    }
  }
}

function applyFrame(view: BuddyView | null, frame: BuddyFrame, state: BuddyState): BuddyView | null {
  if (frame.type === 'snapshot') {
    return frame.view;
  }
  const current: BuddyView = view ?? { runId: state.runId, pr: state.repo, repo: state.repo, title: state.repo, status: 'idle', entries: [], fixes: [], done: false };
  switch (frame.type) {
    case 'entry':
      return { ...current, entries: upsert(current.entries, frame.entry) };
    case 'delta': {
      const existing = current.entries.find(entry => entry.id === frame.entryId);
      if (existing?.kind === 'buddy') {
        return { ...current, entries: current.entries.map(entry => entry.id === frame.entryId ? { ...existing, text: existing.text + frame.text } : entry) };
      }
      return { ...current, entries: [...current.entries, { kind: 'buddy', id: frame.entryId, at: new Date().toISOString(), text: frame.text }] };
    }
    case 'status': {
      const { error: _error, ...rest } = current;
      return { ...rest, status: frame.status, ...frame.error !== undefined ? { error: frame.error } : {} };
    }
    case 'fixes':
      return { ...current, fixes: frame.fixes, done: frame.done };
  }
}

function upsert(entries: readonly BuddyEntry[], entry: BuddyEntry): readonly BuddyEntry[] {
  return entries.some(e => e.id === entry.id) ? entries.map(e => e.id === entry.id ? entry : e) : [...entries, entry];
}

/** What the overlay shows the buddy doing; `online`: the server is reachable (the client's signal). */
export function buddyPhase(state: BuddyState, online: boolean): BuddyPhase {
  if (!online) {
    return 'offline';
  }
  return state.view?.status ?? 'thinking';
}

/** A turn runs: no message can be sent until it ends (or is stopped). */
export function isBusy(state: BuddyState): boolean {
  const status = state.view?.status;
  return status === 'thinking' || status === 'streaming';
}

/** The review is done: the buddy showed the whole fix list. The hook step 5's "Rerun with fixes" waits for. */
export function reviewDone(state: BuddyState | null): boolean {
  return state?.view?.done === true;
}

export function fixesOf(state: BuddyState | null): readonly ReviewFix[] {
  return state?.view?.fixes ?? [];
}

/** The proposals the user said No change to: the Fixes tab's "Decided, no change". */
export function declined(state: BuddyState): readonly (BuddyEntry & { kind: 'proposal' })[] {
  return (state.view?.entries ?? []).filter((entry): entry is BuddyEntry & { kind: 'proposal' } => entry.kind === 'proposal' && entry.state === 'declined');
}

/** A fix's number as the user sees it: its place in the list. */
export function fixNumber(state: BuddyState, fixId: string): number {
  return fixesOf(state).findIndex(fix => fix.id === fixId) + 1;
}

/** What goes with a message: the review's selection (when it is this PR) and the finding asked about. */
export function buddyContext(review: ReviewContext | null, state: BuddyState): BuddyContext | undefined {
  const here = review !== null && review.repo === state.repo;
  const line = here ? review.line : null;
  const context: BuddyContext = {
    ...here && review.file !== undefined ? { file: review.file.path } : line !== null ? { file: line.file } : {},
    ...here && review.symbol !== undefined ? { symbol: review.symbol.id } : line?.symbol !== undefined ? { symbol: line.symbol } : {},
    ...line !== null ? { line: { side: line.side, line: line.line, t: line.t, text: line.text } } : {},
    ...state.finding !== null ? { finding: state.finding } : {},
  };
  return Object.keys(context).length > 0 ? context : undefined;
}

/** The "About:" line over the composer, in words; null for the PR as a whole. */
export function aboutText(context: BuddyContext | undefined): string | null {
  if (context === undefined) {
    return null;
  }
  const parts: string[] = [];
  if (context.symbol !== undefined) {
    parts.push(context.symbol.split('#').at(-1) ?? context.symbol);
  } else if (context.file !== undefined) {
    parts.push(context.file.split('/').at(-1) ?? context.file);
  }
  if (context.line !== undefined) {
    parts.push(`${context.line.side === 'o' ? 'old' : 'new'} line ${context.line.line}`);
  }
  if (context.finding !== undefined) {
    parts.push(context.finding);
  }
  return parts.join(' · ');
}
