import { describe, expect, it } from 'vitest';
import type { BuddyFrame } from '../../contract/ui-api-contract';
import { BuddyReducer, aboutText, buddyContext, buddyPhase, isBusy, reviewDone } from './buddy-reducer';
import type { BuddyState } from './buddy-state';
import type { ReviewContext } from './review-reducer';
import { buddyView, file, reviewFix, symbol } from './review-fixtures.test-support';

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

  const sym = symbol('src/orders/orders.service.ts#OrdersService.create');
  const review = (overrides: Partial<ReviewContext> = {}): ReviewContext => ({
    runId: 'r', repo: 'backend', file: file('src/orders/orders.service.ts'), symbol: sym, line: null, steps: [], ...overrides,
  });

  it('builds the context from the selection of this PR and the finding', () => {
    const line = { repo: 'backend', file: 'src/orders/orders.service.ts', side: 'n' as const, line: 22, t: '+' as const, text: 'x', steps: [] };
    const context = buddyContext(review({ line }), { ...start(), finding: 'untested' });
    expect(context).toEqual({
      file: 'src/orders/orders.service.ts', symbol: sym.id, line: { side: 'n', line: 22, t: '+', text: 'x' }, finding: 'untested',
    });
    expect(aboutText(context)).toBe('OrdersService.create · new line 22 · untested');
  });

  it('ignores the selection of another PR and sends nothing for the PR as a whole', () => {
    expect(buddyContext(review({ repo: 'frontend' }), start())).toBeUndefined();
    expect(buddyContext(null, start())).toBeUndefined();
    expect(aboutText(undefined)).toBeNull();
    expect(aboutText({ file: 'src/a/b.ts', line: { side: 'o', line: 3, t: '-', text: '' } })).toBe('b.ts · old line 3');
  });
});
