/** @mechanic buddy-view-store */
import { parseSubjectKey } from '../../contract/ui-api-contract';
import type { BuddyContext, BuddyEntry, BuddyFrame, BuddyView, FixDraft, ReviewFix } from '../../contract/ui-api-contract';
import type { BuddyPhase, BuddyState } from './buddy-state';

export type BuddyAction =
  | { readonly type: 'frame'; readonly frame: BuddyFrame }
  | { readonly type: 'view'; readonly view: BuddyView }
  | { readonly type: 'connected'; readonly on: boolean }
  | { readonly type: 'open'; readonly on: boolean }
  | { readonly type: 'tab'; readonly tab: BuddyState['tab'] }
  | { readonly type: 'compose'; readonly text: string }
  | { readonly type: 'ask'; readonly about: BuddyContext | null }
  | { readonly type: 'sent' }
  | { readonly type: 'failed'; readonly message: string }
  | { readonly type: 'dismiss' };

/** Folds stream frames and overlay actions into buddy-view-state (a Reducer: state in, new state out). */
export class BuddyReducer {
  public initial(runId: string, subject: string, open = true): BuddyState {
    return { runId, subject, view: null, connected: false, open, tab: 'chat', compose: '', about: null, failure: null };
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
        return { ...state, open: true, tab: 'chat', about: action.about };
      case 'sent':
        return { ...state, compose: '', about: null, failure: null };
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
  const current: BuddyView = view ?? emptyView(state);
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
    case 'comments':
      return { ...current, comments: frame.count };
  }
}

/** The view before the first snapshot, from the subject key alone. */
function emptyView(state: BuddyState): BuddyView {
  const base = { runId: state.runId, status: 'idle', entries: [], fixes: [], done: false, comments: 0 } as const;
  const ref = parseSubjectKey(state.subject);
  if (ref?.kind === 'step') {
    return { ...base, subject: { kind: 'step', path: ref.path, label: ref.path }, pr: '', repo: '', title: ref.path };
  }
  return { ...base, subject: { kind: 'pr', pr: state.subject, id: state.subject }, pr: state.subject, repo: state.subject, title: state.subject };
}

/** The buddy reviews a step's outputs rather than a PR. */
export function isStepSubject(state: BuddyState): boolean {
  return parseSubjectKey(state.subject)?.kind === 'step';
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

/**
 * What goes with a message: what was asked about (a PR's finding; a step's output, line or output
 * comment), if anything. The buddy knows its subject and reads the user's comments on the server.
 */
export function buddyContext(state: BuddyState): BuddyContext | undefined {
  return state.about ?? undefined;
}

/** The note that tells the user the buddy reads their comments (dyffle's, or a step's output comments); null while there are none. */
export function commentsNote(state: BuddyState): string | null {
  const count = state.view?.comments ?? 0;
  return count === 0 ? null : `${count} comment${count === 1 ? '' : 's'} on this ${isStepSubject(state) ? 'step' : 'PR'}: the buddy reads them`;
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
  } else if (context.output !== undefined) {
    parts.push(context.line !== undefined ? `${context.output}:${context.line}` : context.output);
  }
  if (context.comment !== undefined) {
    parts.push(`comment ${context.comment}`);
  }
  if (context.finding !== undefined) {
    parts.push(context.finding);
  }
  return parts.join(' · ');
}

/** Where a fix points, in a few words: a pipeline file, an output and line of a step, or a place in the code; else the whole step or PR. */
export function fixPlace(fix: Pick<FixDraft, 'file' | 'symbol' | 'line' | 'output' | 'pipeline'>, ofStep: boolean): string {
  if (fix.pipeline !== undefined) {
    return `${fix.pipeline.target} · step ${fix.pipeline.step}`;
  }
  const line = fix.line === undefined ? '' : `:${fix.line}`;
  const parts: string[] = [];
  if (fix.output !== undefined) {
    parts.push(`${fix.output}${line}`);
  } else if (fix.file !== undefined) {
    parts.push(`${fix.file.split('/').at(-1) ?? fix.file}${line}`);
  }
  if (fix.symbol !== undefined) {
    parts.push(fix.symbol);
  }
  return parts.length > 0 ? parts.join(' · ') : ofStep ? 'whole step' : 'whole PR';
}
