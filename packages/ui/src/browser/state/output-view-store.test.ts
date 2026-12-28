import { describe, expect, it } from 'vitest';
import type { BuddyContext, NodeOutput, OutputCommentBody, OutputLineComment, OutputReview, OutputViewedBody, StepProvenance } from '../../contract/ui-api-contract';
import type { StepReviewFrameListener } from './buddy-store';
import { OutputViewStore } from './output-view-store';
import { stepNode, stepOutput } from './review-fixtures.test-support';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

class FakeApi {
  public reads: string[] = [];
  public provenanceCalls: string[] = [];
  public viewedCalls: OutputViewedBody[] = [];
  public failRead = false;
  public failViewed = false;
  public texts: Record<string, string> = { 'scope.md': '# Scope\ntext', summary: 'Done.' };

  public readOutput(_runId: string, path: string, name: string): Promise<NodeOutput> {
    this.reads.push(`${path}:${name}`);
    if (this.failRead) {
      return Promise.reject(new Error('gone'));
    }
    return Promise.resolve({ name, text: this.texts[name] ?? '', type: name === 'summary' ? 'summary' : 'md', hash: 'a'.repeat(64) });
  }

  public getStepProvenance(runId: string, path: string): Promise<StepProvenance> {
    this.provenanceCalls.push(path);
    return Promise.resolve({ runId, path, label: path, kind: 'agent', status: 'succeeded', context: [], outputs: [], transcript: path, turns: 3 });
  }

  public review: OutputReview = { path: 'scope', comments: [], overall: '', viewed: [] };
  public reviewCalls: string[] = [];
  public writes: string[] = [];
  public failWrite = false;
  private nextId = 1;

  public getStepReview(_runId: string, path: string): Promise<OutputReview> {
    this.reviewCalls.push(path);
    return Promise.resolve({ ...this.review, path });
  }

  public addStepComment(_runId: string, path: string, body: OutputCommentBody): Promise<OutputReview> {
    return this.write(`add ${body.output}:${body.line} ${body.text}`, () => {
      const comment: OutputLineComment = { id: `oc${this.nextId++}`, ...body, createdAt: 't', updatedAt: 't' };
      this.review = { ...this.review, path, comments: [...this.review.comments, comment] };
    });
  }

  public updateStepComment(_runId: string, _path: string, id: string, patch: { text: string }): Promise<OutputReview> {
    return this.write(`edit ${id} ${patch.text}`, () => {
      this.review = { ...this.review, comments: this.review.comments.map(c => c.id === id ? { ...c, text: patch.text } : c) };
    });
  }

  public removeStepComment(_runId: string, _path: string, id: string): Promise<OutputReview> {
    return this.write(`remove ${id}`, () => {
      this.review = { ...this.review, comments: this.review.comments.filter(c => c.id !== id) };
    });
  }

  public setStepOverall(_runId: string, _path: string, body: { text: string }): Promise<OutputReview> {
    return this.write(`overall ${body.text}`, () => {
      this.review = { ...this.review, overall: body.text };
    });
  }

  private write(call: string, change: () => void): Promise<OutputReview> {
    this.writes.push(call);
    if (this.failWrite) {
      return Promise.reject(new Error('offline'));
    }
    change();
    return Promise.resolve(this.review);
  }

  public setStepViewed(_runId: string, path: string, body: OutputViewedBody): Promise<OutputReview> {
    this.viewedCalls.push(body);
    return this.failViewed
      ? Promise.reject(new Error('offline'))
      : Promise.resolve({ path, comments: [], overall: '', viewed: body.viewed ? [body.output] : [] });
  }
}

class FakeBuddy {
  public opened: string[] = [];
  public asked: (BuddyContext | string | null | undefined)[] = [];
  public listener: StepReviewFrameListener | undefined;

  public open(runId: string, subject: string): void {
    this.opened.push(`${runId} ${subject}`);
  }

  public ask(about?: BuddyContext | string | null): void {
    this.asked.push(about);
  }

  public onStepReview(listener: StepReviewFrameListener): () => void {
    this.listener = listener;
    return () => undefined;
  }
}

const scope = stepNode('scope', { outputs: [stepOutput('scope.md'), stepOutput('summary', { hash: 'b'.repeat(64) })] });

describe('OutputViewStore', () => {
  it('loads an output and its provenance, and renders its plan', async () => {
    const api = new FakeApi();
    const store = new OutputViewStore(api);
    store.open('r', scope, 'scope.md');
    expect(store.state.value).toMatchObject({ status: 'loading', output: 'scope.md', tab: 'output' });
    await flush();
    expect(store.state.value).toMatchObject({ status: 'ready', content: { text: '# Scope\ntext' }, plan: { kind: 'markdown' }, provenance: { turns: 3 } });
  });

  it('reads an output once per hash and the provenance once per node', async () => {
    const api = new FakeApi();
    const store = new OutputViewStore(api);
    store.open('r', scope, 'scope.md');
    await flush();
    store.setTab('making');
    store.open('r', scope, 'summary');
    await flush();
    store.open('r', scope, 'scope.md');
    expect(store.state.value).toMatchObject({ status: 'ready', output: 'scope.md', tab: 'making' });
    expect(api.reads).toEqual(['scope:scope.md', 'scope:summary']);
    expect(api.provenanceCalls).toEqual(['scope']);
    // A new hash (a rerun wrote it again) reads it again.
    store.open('r', stepNode('scope', { outputs: [stepOutput('scope.md', { hash: 'c'.repeat(64) })] }), 'scope.md');
    expect(api.reads).toHaveLength(3);
  });

  it('says why an output cannot be shown, without reading it', () => {
    const api = new FakeApi();
    const store = new OutputViewStore(api);
    store.open('r', stepNode('scope', { status: 'pending' }));
    expect(store.state.value).toMatchObject({ status: 'didnt-run', words: { title: "Step didn't run" } });
    store.open('r', stepNode('scope', { outputs: [stepOutput('scope.md', { exists: false })] }), 'scope.md');
    expect(store.state.value).toMatchObject({ status: 'missing' });
    store.open('r', stepNode('verify', { kind: 'command', outputs: [] }));
    expect(store.state.value).toMatchObject({ status: 'no-outputs', output: null });
    expect(api.reads).toEqual([]);
    expect(api.provenanceCalls).toEqual(['scope', 'verify']);
  });

  it('turns a failed read into an error state that Retry reads again', async () => {
    const api = new FakeApi();
    api.failRead = true;
    const store = new OutputViewStore(api);
    store.open('r', scope, 'scope.md');
    await flush();
    expect(store.state.value).toMatchObject({ status: 'error', words: { text: 'gone' } });
    api.failRead = false;
    store.retry();
    await flush();
    expect(store.state.value?.status).toBe('ready');
  });

  it('marks viewed at once, tells the listener, and puts the mark back when the save fails', async () => {
    const api = new FakeApi();
    const heard: OutputReview[] = [];
    const store = new OutputViewStore(api, review => heard.push(review));
    store.open('r', scope, 'scope.md');
    await flush();
    const saving = store.setViewed(true);
    expect(store.state.value?.viewed).toBe(true);
    await saving;
    expect(api.viewedCalls).toEqual([{ output: 'scope.md', viewed: true }]);
    expect(heard[0]?.viewed).toEqual(['scope.md']);
    api.failViewed = true;
    await store.setViewed(false);
    expect(store.state.value?.viewed).toBe(true);
    expect(store.state.value?.error).toContain('offline');
  });

  it('follows a viewed mark the picker\'s list changed, without reading again', async () => {
    const api = new FakeApi();
    const store = new OutputViewStore(api);
    store.open('r', scope, 'scope.md');
    await flush();
    store.open('r', stepNode('scope', { outputs: [stepOutput('scope.md', { viewed: true }), stepOutput('summary')] }), 'scope.md');
    expect(store.state.value?.viewed).toBe(true);
    expect(api.reads).toHaveLength(1);
  });

  it('drops a late answer for an output no longer shown', async () => {
    const api = new FakeApi();
    const store = new OutputViewStore(api);
    store.open('r', scope, 'scope.md');
    store.open('r', stepNode('scope', { status: 'skipped' }));
    await flush();
    expect(store.state.value?.status).toBe('didnt-run');
  });

  it('loads the step review once per node', async () => {
    const api = new FakeApi();
    api.review = { path: 'scope', comments: [], overall: 'Looks right', viewed: [] };
    const store = new OutputViewStore(api);
    store.open('r', scope, 'scope.md');
    store.open('r', scope, 'summary');
    await flush();
    expect(api.reviewCalls).toEqual(['scope']);
    expect(store.state.value).toMatchObject({ overall: 'Looks right', reviewLoaded: true });
  });

  it('writes a line comment, edits and removes it, telling the listener each time', async () => {
    const api = new FakeApi();
    const heard: OutputReview[] = [];
    const store = new OutputViewStore(api, review => heard.push(review));
    store.open('r', scope, 'scope.md');
    await flush();
    store.startComment(2);
    expect(store.state.value?.commentLine).toBe(2);
    expect(await store.saveComment('  Too vague  ')).toBe(true);
    expect(store.state.value).toMatchObject({ commentLine: null, comments: [{ id: 'oc1', line: 2, text: 'Too vague' }] });
    await store.editComment('oc1', 'Name the API');
    expect(store.state.value?.comments[0]?.text).toBe('Name the API');
    await store.removeComment('oc1');
    expect(store.state.value?.comments).toEqual([]);
    expect(api.writes).toEqual(['add scope.md:2 Too vague', 'edit oc1 Name the API', 'remove oc1']);
    expect(heard).toHaveLength(3);
  });

  it('opens a composer only on a line that takes a comment, and cancels it', async () => {
    const api = new FakeApi();
    const store = new OutputViewStore(api);
    store.open('r', scope, 'scope.md');
    await flush();
    store.startComment(9);
    expect(store.state.value?.commentLine).toBeNull();
    expect(await store.saveComment('nowhere')).toBe(false);
    store.startComment(1);
    store.cancelComment();
    expect(store.state.value?.commentLine).toBeNull();
    expect(api.writes).toEqual([]);
  });

  it('keeps the composer open and says why when a save fails', async () => {
    const api = new FakeApi();
    api.failWrite = true;
    const heard: OutputReview[] = [];
    const store = new OutputViewStore(api, review => heard.push(review));
    store.open('r', scope, 'scope.md');
    await flush();
    store.startComment(1);
    expect(await store.saveComment('Lost?')).toBe(false);
    expect(store.state.value).toMatchObject({ commentLine: 1, comments: [] });
    expect(store.state.value?.error).toContain('offline');
    expect(heard).toEqual([]);
    store.dismiss();
    expect(store.state.value?.error).toBeNull();
  });

  it('saves the overall comment, and skips an unchanged one', async () => {
    const api = new FakeApi();
    const store = new OutputViewStore(api);
    store.open('r', scope, 'scope.md');
    await flush();
    await store.setOverall('Good scope');
    await store.setOverall(' Good scope ');
    expect(api.writes).toEqual(['overall Good scope']);
    expect(store.state.value?.overall).toBe('Good scope');
  });

  it('asks the step buddy about the output, a line or a comment', async () => {
    const api = new FakeApi();
    const buddy = new FakeBuddy();
    const store = new OutputViewStore(api, undefined, buddy);
    store.open('r', scope, 'scope.md');
    await flush();
    store.ask();
    store.ask(2, 'oc1');
    expect(buddy.opened).toEqual(['r ~steps/scope', 'r ~steps/scope']);
    expect(buddy.asked).toEqual([{ output: 'scope.md' }, { output: 'scope.md', line: 2, comment: 'oc1' }]);
  });

  it('follows the reviews the step buddy relays, and passes them on', async () => {
    const api = new FakeApi();
    const buddy = new FakeBuddy();
    const heard: OutputReview[] = [];
    const store = new OutputViewStore(api, review => heard.push(review), buddy);
    store.open('r', scope, 'scope.md');
    await flush();
    const relayed: OutputReview = { path: 'scope', comments: [], overall: 'From my phone', viewed: ['scope.md'] };
    buddy.listener?.('r', relayed);
    expect(store.state.value).toMatchObject({ overall: 'From my phone', viewed: true });
    expect(heard).toEqual([relayed]);
  });
});
