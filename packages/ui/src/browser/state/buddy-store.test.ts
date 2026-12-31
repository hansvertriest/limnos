import { describe, expect, it } from 'vitest';
import type { BuddyContext, BuddyFrame, BuddyView, ReviewBase, SavedFix } from '../../contract/ui-api-contract';
import { BuddyStore } from './buddy-store';
import type { BuddyApi } from './buddy-store';
import { buddyView, reviewFix } from './review-fixtures.test-support';

/** A fake server: records calls, lets the test push frames and hold answers back. */
class FakeBuddyApi implements BuddyApi {
  public readonly starts: string[] = [];
  public readonly sent: { text: string; context?: BuddyContext; voice?: boolean; base?: ReviewBase }[] = [];
  public readonly startBases: (ReviewBase | undefined)[] = [];
  public readonly streams = new Map<string, (frame: BuddyFrame) => void>();
  public readonly unsubscribed: string[] = [];
  public failSend: string | null = null;
  public hold: ((view: BuddyView) => void) | null = null;

  public streamBuddy(_runId: string, repo: string, onFrame: (frame: BuddyFrame) => void): () => void {
    this.streams.set(repo, onFrame);
    return () => this.unsubscribed.push(repo);
  }

  public startBuddy(_runId: string, repo: string, base?: ReviewBase): Promise<BuddyView> {
    this.starts.push(repo);
    this.startBases.push(base);
    if (this.hold !== null) {
      return new Promise(resolve => {
        this.hold = resolve;
      });
    }
    return Promise.resolve(buddyView({ repo }));
  }

  public sendBuddy(_runId: string, repo: string, text: string, context?: BuddyContext, voice = false, base?: ReviewBase): Promise<BuddyView> {
    if (this.failSend !== null) {
      return Promise.reject(new Error(this.failSend));
    }
    this.sent.push({ text, ...context !== undefined ? { context } : {}, ...voice ? { voice } : {}, ...base !== undefined ? { base } : {} });
    return Promise.resolve(buddyView({ repo, status: 'thinking' }));
  }

  public stopBuddy(): Promise<BuddyView> {
    return Promise.resolve(buddyView());
  }

  public finishBuddy(): Promise<BuddyView> {
    return Promise.resolve(buddyView({ done: true }));
  }

  public decideProposal(): Promise<BuddyView> {
    return Promise.resolve(buddyView());
  }

  public updateFix(): Promise<BuddyView> {
    return Promise.resolve(buddyView());
  }

  public removeFix(): Promise<BuddyView> {
    return Promise.resolve(buddyView());
  }

  public saveFixToProject(_runId: string, _repo: string, fix: string): Promise<SavedFix> {
    return fix === 'f1' ? Promise.resolve({ file: 'context/rules.md' }) : Promise.reject(new Error('it does not apply'));
  }
}

describe('buddy-store', () => {
  it('opens with the review on a wide screen, as the pill on a narrower one, then as the user left it', async () => {
    const narrow = new BuddyStore(new FakeBuddyApi(), () => false);
    narrow.open('r', 'backend');
    await Promise.resolve();
    expect(narrow.state.value?.open).toBe(false);
    narrow.ask(null);
    expect(narrow.state.value?.open).toBe(true);
    narrow.setOpen(true);
    narrow.open('r', 'frontend');
    expect(narrow.state.value?.open).toBe(true);
    const wide = new BuddyStore(new FakeBuddyApi(), () => true);
    wide.open('r', 'backend');
    expect(wide.state.value?.open).toBe(true);
    wide.setOpen(false);
    wide.open('r', 'frontend');
    expect(wide.state.value?.open).toBe(false);
  });

  it('finishes the review on the server, without a message to the buddy', async () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api);
    store.open('r', 'backend');
    await Promise.resolve();
    expect(await store.finish()).toBe(true);
    expect(store.done.value).toBe(true);
    expect(api.sent).toEqual([]);
  });

  it('follows the stream and asks the buddy to start when a PR opens', async () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api);
    store.open('r', 'backend');
    await Promise.resolve();
    expect(api.starts).toEqual(['backend']);
    api.streams.get('backend')?.({ type: 'snapshot', view: buddyView({ entries: [{ kind: 'buddy', id: 'e1', at: 't', text: 'Hi' }] }) });
    expect(store.state.value?.connected).toBe(true);
    expect(store.state.value?.view?.entries).toHaveLength(1);

    store.open('r', 'backend');
    expect(api.starts).toEqual(['backend']);
  });

  it('sends what was typed with the finding asked about and clears the composer', async () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api);
    store.open('r', 'backend');
    store.compose('  why this?  ');
    store.ask('broken reference');
    expect(await store.send()).toBe(true);
    expect(api.sent).toEqual([{ text: 'why this?', context: { finding: 'broken reference' } }]);
    expect(store.state.value).toMatchObject({ compose: '', about: null });
    expect(store.state.value?.view?.status).toBe('thinking');
  });

  it('sends a given text (the voice transcript) and refuses an empty one', async () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api);
    store.open('r', 'backend');
    expect(await store.send('   ')).toBe(false);
    expect(await store.send('typed words')).toBe(true);
    expect(await store.send('spoken words', { voice: true })).toBe(true);
    expect(api.sent).toEqual([{ text: 'typed words' }, { text: 'spoken words', voice: true }]);
  });

  it('shows a failed send and keeps what was typed', async () => {
    const api = new FakeBuddyApi();
    api.failSend = 'buddy is busy';
    const store = new BuddyStore(api);
    store.open('r', 'backend');
    store.compose('hello');
    expect(await store.send()).toBe(false);
    expect(store.state.value).toMatchObject({ failure: 'buddy is busy', compose: 'hello' });
    store.dismissFailure();
    expect(store.state.value?.failure).toBeNull();
  });

  it('drops a late answer for a PR that is no longer open', async () => {
    const api = new FakeBuddyApi();
    api.hold = () => undefined;
    const store = new BuddyStore(api);
    store.open('r', 'backend');
    const answer = api.hold;
    api.hold = null;
    store.open('r', 'frontend');
    expect(api.unsubscribed).toEqual(['backend']);
    answer?.(buddyView({ repo: 'backend', status: 'streaming' }));
    await Promise.resolve();
    expect(store.state.value?.subject).toBe('frontend');
    expect(store.state.value?.view?.repo).not.toBe('backend');
    api.streams.get('backend')?.({ type: 'status', status: 'error' });
    expect(store.state.value?.view?.status).not.toBe('error');
  });

  it('follows a step\'s buddy by its subject key and sends its output line as context', async () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api);
    store.open('r', 'backend');
    store.open('r', '~steps/plan');
    expect(api.unsubscribed).toEqual(['backend']);
    expect(api.starts).toEqual(['backend', '~steps/plan']);
    expect([...api.streams.keys()]).toEqual(['backend', '~steps/plan']);
    expect(store.state.value?.subject).toBe('~steps/plan');
    store.ask({ output: 'scope', line: 3 });
    expect(await store.send('is this right?')).toBe(true);
    expect(api.sent).toEqual([{ text: 'is this right?', context: { output: 'scope', line: 3 } }]);
  });

  it('keeps the overlay collapsed across PRs once the user collapsed it', () => {
    const store = new BuddyStore(new FakeBuddyApi());
    store.open('r', 'backend');
    store.setOpen(false);
    store.open('r', 'frontend');
    expect(store.state.value?.open).toBe(false);
  });

  it('saves a pipeline fix into the project file, and shows why when it can\'t', async () => {
    const store = new BuddyStore(new FakeBuddyApi());
    store.open('r', 'backend');
    expect(await store.saveFixToProject('f1')).toBe('context/rules.md');
    expect(await store.saveFixToProject('f2')).toBeUndefined();
    expect(store.state.value?.failure).toBe('it does not apply');
  });

  it('sends the review base shown with a PR\'s start and messages, tells the server of a switch at once, and none for a step', async () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api, () => true);
    store.open('r', 'backend', 'parent');
    await store.send('first');
    store.setBase('run');
    store.open('r', 'backend', 'run');
    await store.send('second');
    // The switch is a start with the new base (the server greets once), so a fix card answered next reads it too.
    expect(api.starts).toEqual(['backend', 'backend']);
    expect(api.startBases).toEqual(['parent', 'run']);
    expect(api.sent.map(m => m.base)).toEqual(['parent', 'run']);
    store.open('r', '~steps/build');
    await store.send('a step');
    expect(api.startBases.at(-1)).toBeUndefined();
    expect(api.sent.at(-1)?.base).toBeUndefined();
  });

  it('follows a subject without starting its buddy, also when its base changes, until it is opened', async () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api);
    store.follow('r', 'backend', 'parent');
    api.streams.get('backend')?.({ type: 'snapshot', view: buddyView({ fixes: [reviewFix('f1')] }) });
    expect(store.fixes.value).toHaveLength(1);
    store.follow('r', 'backend', 'run');
    store.setBase('parent');
    store.follow('r', '~steps/plan');
    store.follow('r', 'backend', 'run');
    expect(await store.finish()).toBe(true);
    expect(api.starts).toEqual([]);

    store.open('r', 'backend');
    expect(api.starts).toEqual(['backend']);
    expect(api.startBases).toEqual(['run']);
    expect(store.fixes.value).toBeDefined();
    store.open('r', 'backend');
    store.follow('r', 'backend');
    expect(api.starts).toEqual(['backend']);
    // Started, so a switch of base tells the server at once again.
    store.setBase('parent');
    expect(api.startBases).toEqual(['run', 'parent']);
  });

  it('starts each subject it opens, also after following it before', () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api);
    store.follow('r', 'backend');
    store.open('r', 'backend');
    store.follow('r', 'frontend');
    expect(api.starts).toEqual(['backend']);
    store.open('r', 'frontend');
    expect(api.starts).toEqual(['backend', 'frontend']);
  });

  it('lets a message sent first take the greeting\'s place, and still starts when it failed', async () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api);
    store.follow('r', 'backend', 'run');
    const sending = store.send('Line 3 is wrong');
    // Opened while the message is on its way: a start now could greet first and refuse it as busy.
    store.open('r', 'backend');
    expect(await sending).toBe(true);
    store.open('r', 'backend');
    expect(api.starts).toEqual([]);
    expect(api.sent).toEqual([{ text: 'Line 3 is wrong', base: 'run' }]);

    api.failSend = 'no network';
    store.follow('r', 'frontend');
    expect(await store.send('hello')).toBe(false);
    store.open('r', 'frontend');
    expect(api.starts).toEqual(['frontend']);
  });
  it('keeps an unsent message per run and subject, with what it asks about', () => {
    const store = new BuddyStore(new FakeBuddyApi());
    store.follow('r', 'backend');
    store.ask('broken reference');
    store.compose('why this?');
    store.follow('r', 'frontend');
    expect(store.state.value).toMatchObject({ compose: '', about: null });
    store.compose('and this?');
    store.follow('r2', 'backend');
    expect(store.state.value?.compose).toBe('');
    store.close();
    store.follow('r', 'backend');
    expect(store.state.value).toMatchObject({ compose: 'why this?', about: { finding: 'broken reference' } });
    store.compose('');
    store.follow('r', 'frontend');
    expect(store.state.value?.compose).toBe('and this?');
    store.follow('r', 'backend');
    expect(store.state.value).toMatchObject({ compose: '', about: null });
  });

  it('keeps no message that was sent, also when its subject was left meanwhile', async () => {
    const api = new FakeBuddyApi();
    const store = new BuddyStore(api);
    store.follow('r', 'backend');
    store.compose('hello');
    const sending = store.send();
    store.follow('r', 'frontend');
    expect(await sending).toBe(true);
    store.follow('r', 'backend');
    expect(store.state.value?.compose).toBe('');

    api.failSend = 'no network';
    store.compose('again');
    const failing = store.send();
    store.follow('r', 'frontend');
    expect(await failing).toBe(false);
    store.follow('r', 'backend');
    expect(store.state.value?.compose).toBe('again');
  });
});
