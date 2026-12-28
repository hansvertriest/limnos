import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Run, RunDetails, StepRun } from '@limnos/engine';
import type { StepOutputType, StepReviewList, StepReviewNode } from '../../contract/ui-api-contract.js';
import { FileBuddyLogStore, NewerFormatError } from '../buddy/buddy-log-store.js';
import { StepOutputReview, OutputReviewRefused } from './step-output-review.js';
import type { OutputSource } from './step-output-review.js';
import { sha256 } from './step-review.js';

/** Outputs by run, then `path name`. */
type Outputs = Record<string, Record<string, { text: string; type: StepOutputType }>>;

const SCOPE = '# Scope\nline two\nline three\n';

describe('StepOutputReview', () => {
  let dir: string;
  let store: FileBuddyLogStore;
  let outputs: Outputs;
  let parents: Record<string, string>;
  let review: StepOutputReview;

  const source: OutputSource = {
    list: runId => Promise.resolve(runId in outputs ? listOf(runId) : undefined),
    output: (runId, path, name) => {
      const output = outputs[runId]?.[`${path} ${name}`];
      return Promise.resolve(output === undefined ? undefined : { ...output, hash: sha256(output.text) });
    },
    hashOf: (runId, path, name) => {
      const output = outputs[runId]?.[`${path} ${name}`];
      return Promise.resolve(output === undefined ? undefined : sha256(output.text));
    },
  };

  function listOf(runId: string): StepReviewList {
    const node = (path: string, names: string[]): StepReviewNode => ({
      type: 'node', path, label: path, kind: 'agent', status: 'succeeded', fixes: 0,
      outputs: names.map(name => {
        const output = outputs[runId]?.[`${path} ${name}`];
        return { name, type: output?.type ?? 'text', exists: output !== undefined, ...output !== undefined ? { hash: sha256(output.text) } : {}, viewed: false, comments: 0 };
      }),
    });
    return {
      runId,
      entries: [
        node('plan', ['plan', 'summary']),
        { type: 'stack', path: 'build', label: 'build', status: 'succeeded', slices: [{ key: '01-a', label: 'build:01', nodes: [node('build/01-a/implement', ['summary'])] }] },
      ],
      progress: { viewed: 0, present: 3 },
    };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'limnos-output-review-'));
    store = new FileBuddyLogStore(dir);
    outputs = {
      r1: {
        'plan plan': { text: SCOPE, type: 'md' },
        'plan summary': { text: 'Planned.', type: 'summary' },
        'build/01-a/implement summary': { text: 'Done.', type: 'summary' },
      },
    };
    parents = {};
    const engine = {
      getRun: (id: string) => Promise.resolve(id in outputs
        ? { run: { id, ...parents[id] !== undefined ? { parent: parents[id] } : {} } as unknown as Run, steps: [{ path: 'plan', outputs: { plan: '/runs/r/steps/plan/output/scope.md' } } as unknown as StepRun] } satisfies RunDetails
        : undefined),
    };
    review = new StepOutputReview(store, source, engine, () => new Date('2026-12-28T10:00:00Z'));
  });

  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('keeps line comments on md and summary outputs, on lines they have', async () => {
    const after = await review.addComment('r1', 'plan', { output: 'plan', line: 3, text: ' tighten this ' });
    expect(after.comments).toEqual([{ id: 'c1', output: 'plan', line: 3, text: 'tighten this', createdAt: '2026-12-28T10:00:00.000Z', updatedAt: '2026-12-28T10:00:00.000Z' }]);
    await expect(review.addComment('r1', 'plan', { output: 'plan', line: 4, text: 'x' })).rejects.toBeInstanceOf(OutputReviewRefused);
    await expect(review.addComment('r1', 'plan', { output: 'plan', line: 0, text: 'x' })).rejects.toBeInstanceOf(OutputReviewRefused);
    await expect(review.addComment('r1', 'plan', { output: 'nope', line: 1, text: 'x' })).rejects.toBeInstanceOf(OutputReviewRefused);
    outputs['r1'] = { ...outputs['r1'], 'plan data': { text: '{}', type: 'json' } };
    await expect(review.addComment('r1', 'plan', { output: 'data', line: 1, text: 'x' })).rejects.toThrow(/only md and summary/);
    await review.addComment('r1', 'plan', { output: 'summary', line: 1, text: 'fine' });
    await review.updateComment('r1', 'plan', 'c1', 'tighten it');
    const removed = await review.removeComment('r1', 'plan', 'c2');
    expect(removed.comments.map(c => [c.id, c.text])).toEqual([['c1', 'tighten it']]);
    const added = await review.addComment('r1', 'plan', { output: 'summary', line: 1, text: 'again' });
    expect(added.comments.map(c => c.id)).toEqual(['c1', 'c3']);
    await expect(review.removeComment('r1', 'plan', 'c9')).rejects.toBeInstanceOf(OutputReviewRefused);
  });

  it('stores the review atomically in the step folder and refuses a newer format', async () => {
    await review.setOverall('r1', 'plan', ' Good plan. ');
    const file = join(store.folder('r1', '~steps/plan'), 'output-review.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ formatVersion: 1, overall: 'Good plan.' });
    await writeFile(file, JSON.stringify({ formatVersion: 2 }));
    await expect(review.read('r1', 'plan')).rejects.toBeInstanceOf(NewerFormatError);
  });

  it('stamps a viewed mark with the current hash, and drops it once the output changes', async () => {
    expect((await review.setViewed('r1', 'plan', 'plan', true)).viewed).toEqual(['plan']);
    await expect(review.setViewed('r1', 'plan', 'nope', true)).rejects.toBeInstanceOf(OutputReviewRefused);
    outputs['r1'] = { ...outputs['r1'], 'plan plan': { text: 'changed\n', type: 'md' } };
    expect((await review.read('r1', 'plan')).viewed).toEqual([]);
  });

  it('carries marks over from the parent run while the hash is unchanged (q6), and a taken-back mark stops it', async () => {
    await review.setViewed('r1', 'plan', 'plan', true);
    await review.setViewed('r1', 'plan', 'summary', true);
    outputs['r2'] = { ...outputs['r1'], 'plan summary': { text: 'Planned again.', type: 'summary' } };
    parents['r2'] = 'r1';
    expect((await review.read('r2', 'plan')).viewed).toEqual(['plan']);
    await review.setViewed('r2', 'plan', 'plan', false);
    expect((await review.read('r2', 'plan')).viewed).toEqual([]);
    expect([...(await review.read('r1', 'plan')).viewed].sort()).toEqual(['plan', 'summary']);
  });

  it('annotates the list with viewed marks, comment and fix counts, and counts viewed per step', async () => {
    await review.setViewed('r1', 'plan', 'plan', true);
    await review.setViewed('r1', 'build/01-a/implement', 'summary', true);
    await review.addComment('r1', 'plan', { output: 'plan', line: 1, text: 'a' });
    await store.saveFixes('r1', '~steps/plan', { fixes: [{ id: 'f1' } as never], done: false, nextFix: 2 }, { pr: '~steps/plan', repo: '', title: 'plan' });
    const list = await review.annotate(listOf('r1'));
    const plan = list.entries[0];
    expect(plan?.type === 'node' && [plan.fixes, plan.outputs.map(o => [o.name, o.viewed, o.comments])]).toEqual([1, [['plan', true, 1], ['summary', false, 0]]]);
    expect(list.progress).toEqual({ viewed: 2, present: 3 });
    expect(Object.fromEntries(await review.viewedCounts('r1'))).toEqual({
      plan: { viewed: 1, present: 2 },
      'build/01-a/implement': { viewed: 1, present: 1 },
    });
  });

  it('gives the buddy the comments as text, and tells listeners which step changed', async () => {
    expect(await review.promptText('r1', 'plan')).toBe('');
    const changes: string[] = [];
    const stop = review.subscribe(change => changes.push(`${change.runId} ${change.path}`));
    await review.addComment('r1', 'plan', { output: 'plan', line: 2, text: 'say why' });
    await review.addComment('r1', 'plan', { output: 'summary', line: 1, text: 'too short' });
    await review.setOverall('r1', 'plan', 'Mostly fine.');
    stop();
    await review.setOverall('r1', 'plan', 'Fine.');
    expect(changes).toEqual(['r1 plan', 'r1 plan', 'r1 plan']);
    expect(await review.promptText('r1', 'plan')).toBe('overall · Fine.\nabout scope.md:2 · say why\nabout summary:1 · too short');
  });
});
