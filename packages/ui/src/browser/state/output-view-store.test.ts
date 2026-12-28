import { describe, expect, it } from 'vitest';
import type { NodeOutput, OutputReview, OutputViewedBody, StepProvenance } from '../../contract/ui-api-contract';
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

  public setStepViewed(_runId: string, path: string, body: OutputViewedBody): Promise<OutputReview> {
    this.viewedCalls.push(body);
    return this.failViewed
      ? Promise.reject(new Error('offline'))
      : Promise.resolve({ path, comments: [], overall: '', viewed: body.viewed ? [body.output] : [] });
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
});
