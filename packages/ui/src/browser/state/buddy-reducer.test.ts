import { describe, expect, it } from 'vitest';
import type { BuddyFrame } from '../../contract/ui-api-contract';
import { BuddyReducer, aboutText, buddyContext, buddyPhase, commentsNote, isBusy, reviewDone } from './buddy-reducer';
import type { BuddyState } from './buddy-state';
import { buddyView, reviewFix } from './review-fixtures.test-support';

const reducer = new BuddyReducer();
const frame = (state: BuddyState, f: BuddyFrame): BuddyState => reducer.reduce(state, { type: 'frame', frame: f });
const start = (): BuddyState => reducer.initial('r', 'backend');

describe('buddy-reducer frames', () => {
  it('takes the snapshot whole and marks the stream connected', () => {
    const view = buddyView({ entries: [{ kind: 'buddy', id: 'e1', at: 't', text: 'Hi' }] });
    const state = frame(start(), { type: 'snapshot', view });
    expect(state.connected).toBe(true);
    expect(state.view).toEqual(view);
  });

  it('adds an entry, and replaces one with the same id', () => {
    let state = frame(start(), { type: 'snapshot', view: buddyView() });
    const draft = { problem: 'p', fix: 'f', priority: 'must' as const };
    state = frame(state, { type: 'entry', entry: { kind: 'proposal', id: 'p1', at: 't', draft, state: 'pending' } });
    state = frame(state, { type: 'entry', entry: { kind: 'proposal', id: 'p1', at: 't', draft, state: 'logged', fixId: 'f1' } });
    expect(state.view?.entries).toEqual([{ kind: 'proposal', id: 'p1', at: 't', draft, state: 'logged', fixId: 'f1' }]);
  });

  it('appends a delta to its buddy entry, or creates the entry', () => {
    let state = frame(start(), { type: 'delta', entryId: 'e1', text: 'Hel' });
    expect(state.view?.entries).toHaveLength(1);
    state = frame(state, { type: 'delta', entryId: 'e1', text: 'lo.' });
    expect(state.view?.entries[0]).toMatchObject({ kind: 'buddy', id: 'e1', text: 'Hello.' });
  });

  it('sets the status, keeping an error only while it is given', () => {
    let state = frame(start(), { type: 'snapshot', view: buddyView() });
    state = frame(state, { type: 'status', status: 'error', error: 'boom' });
    expect(state.view).toMatchObject({ status: 'error', error: 'boom' });
    state = frame(state, { type: 'status', status: 'thinking' });
    expect(state.view?.status).toBe('thinking');
    expect(state.view?.error).toBeUndefined();
  });

  it('replaces the fix list and the done flag', () => {
    let state = frame(start(), { type: 'snapshot', view: buddyView() });
    state = frame(state, { type: 'fixes', fixes: [reviewFix('f1')], done: true });
    expect(state.view?.fixes.map(f => f.id)).toEqual(['f1']);
    expect(reviewDone(state)).toBe(true);
  });

  it('counts the dyffle comments the buddy reads, as the user saves them', () => {
    let state = frame(start(), { type: 'snapshot', view: buddyView() });
    expect(commentsNote(state)).toBeNull();
    state = frame(state, { type: 'comments', count: 2 });
    expect(commentsNote(state)).toBe('2 comments on this PR: the buddy reads them');
    expect(commentsNote(frame(state, { type: 'comments', count: 1 }))).toBe('1 comment on this PR: the buddy reads them');
  });
});

describe('buddy-reducer actions', () => {
  it('clears the composer, the finding and the failure once sent', () => {
    let state = reducer.reduce(start(), { type: 'compose', text: 'why?' });
    state = reducer.reduce(state, { type: 'ask', finding: 'broken reference' });
    state = reducer.reduce(state, { type: 'failed', message: 'nope' });
    state = reducer.reduce(state, { type: 'sent' });
    expect(state).toMatchObject({ compose: '', finding: null, failure: null });
  });

  it('opens the chat tab when asked about a finding', () => {
    let state = reducer.reduce(reducer.initial('r', 'backend', false), { type: 'tab', tab: 'fixes' });
    state = reducer.reduce({ ...state, open: false }, { type: 'ask', finding: 'x' });
    expect(state).toMatchObject({ open: true, tab: 'chat', finding: 'x' });
  });
});

describe('buddy-reducer selectors', () => {
  it('is busy while thinking or streaming', () => {
    expect(isBusy(start())).toBe(false);
    expect(isBusy({ ...start(), view: buddyView({ status: 'thinking' }) })).toBe(true);
    expect(isBusy({ ...start(), view: buddyView({ status: 'streaming' }) })).toBe(true);
    expect(isBusy({ ...start(), view: buddyView({ status: 'error' }) })).toBe(false);
  });

  it('is done only when the view says so', () => {
    expect(reviewDone(null)).toBe(false);
    expect(reviewDone({ ...start(), view: buddyView() })).toBe(false);
  });

  it('shows offline before anything else, thinking before the first snapshot', () => {
    expect(buddyPhase(start(), false)).toBe('offline');
    expect(buddyPhase(start(), true)).toBe('thinking');
  });

  it('sends the finding asked about, and nothing for the PR as a whole', () => {
    expect(buddyContext({ ...start(), finding: 'untested' })).toEqual({ finding: 'untested' });
    expect(buddyContext(start())).toBeUndefined();
    expect(aboutText(undefined)).toBeNull();
    expect(aboutText({ file: 'src/a/b.ts', symbol: 'src/a/b.ts#B.run' })).toBe('B.run');
    expect(aboutText({ comment: 'c2' })).toBe('comment c2');
  });
});
