import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BuddyFrame, OutputReview, PrReview } from '../../contract/ui-api-contract.js';
import { prReview } from '../../browser/state/review-fixtures.test-support.js';
import { FakeBuddyAgent, says } from '../../testing/fake-buddy-agent.js';
import type { BuddyScript } from '../../testing/fake-buddy-agent.js';
import { FileBuddyLogStore, MemoryBuddyLogStore } from './buddy-log-store.js';
import type { CodeCheckouts } from './code-checkouts.js';
import { STEP_BUDDY_SYSTEM_PROMPT } from './buddy-prompts.js';
import { pipelineFixture } from './pipeline-fixture.test-support.js';
import { ReviewBuddy } from './review-buddy.js';
import { FixRejected } from './fix-list.js';
import { RunPipelines } from './run-pipeline.js';
import { SuggestedPipelines } from './suggested-pipeline.js';
import type { BuddyPrSource, BuddyStepSource } from './review-buddy.js';
import type { StepProvenance } from '../../contract/ui-api-contract.js';

const DRAFT = { file: 'src/orders/orders.service.ts', symbol: 'OrdersService.create', problem: 'It skips the discount', fix: 'Call DiscountService.apply', priority: 'must' } as const;

class Checkouts implements CodeCheckouts {
  public made: string[] = [];
  public closed = false;
  public at(repoDir: string, commit: string): Promise<string> {
    this.made.push(`${repoDir}@${commit}`);
    return Promise.resolve('/checkout');
  }

  public close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

/** The user's dyffle comments per PR key, as the fake source gives them. */
const COMMENTS = new Map<string, { text: string; count: number }>();

function source(review: PrReview = prReview()): BuddyPrSource {
  return {
    comments: (_runId, key) => COMMENTS.get(key) ?? { text: '', count: 0 },
    review: (runId, repo) => Promise.resolve(runId === 'r' && (repo === 'backend' || repo === 'frontend') ? review : undefined),
    pr: (runId, id) => Promise.resolve(runId === 'r' && (id === 'backend' || id === 'frontend') ? { id, key: id, repo: id, repoDir: `/src/${id}`, title: id } : undefined),
    prs: runId => Promise.resolve(runId === 'r' ? ['backend', 'frontend'] : undefined),
  };
}

function setup(...scripts: BuddyScript[]): { buddy: ReviewBuddy; agent: FakeBuddyAgent; store: MemoryBuddyLogStore; checkouts: Checkouts } {
  const agent = new FakeBuddyAgent(...scripts);
  const store = new MemoryBuddyLogStore();
  const checkouts = new Checkouts();
  const buddy = new ReviewBuddy(source(), agent, store, checkouts, () => new Date('2026-12-28T10:00:00Z'));
  return { buddy, agent, store, checkouts };
}

const proposing: BuddyScript = async (_turn, sink, tools) => {
  sink.text('One thing: ');
  sink.toolUse('propose_fix');
  await tools.proposeFix(DRAFT);
  sink.text('Shall I log it?');
  return { ok: true, sessionId: 's1' };
};

describe('ReviewBuddy', () => {
  it('is undefined for an unknown run or repo', async () => {
    const { buddy } = setup();
    expect(await buddy.view('r', 'nope')).toBeUndefined();
    expect(await buddy.start('x', 'backend')).toBeUndefined();
  });

  it('greets once with a digest of the PR, in a checkout of the PR head, streaming the reply', async () => {
    const { buddy, agent, checkouts } = setup(says('Hi: this PR adds discounts.'));
    const frames: BuddyFrame[] = [];
    await buddy.subscribe('r', 'backend', frame => frames.push(frame));
    expect((await buddy.start('r', 'backend'))?.status).toBe('thinking');
    await buddy.start('r', 'backend');
    await buddy.idle('r', 'backend');
    expect(agent.turns).toHaveLength(1);
    expect(agent.turns[0]?.cwd).toBe('/checkout');
    expect(checkouts.made).toEqual([`/src/backend@${'h'.repeat(40)}`]);
    expect(agent.turns[0]?.prompt).toContain('## The PR: repo backend, run r');
    expect(agent.turns[0]?.prompt).toContain('broken reference: still called by total (src/invoice.ts:41)');
    expect(agent.turns[0]?.sessionId).toBeUndefined();
    expect(frames.map(f => f.type)).toEqual(['status', 'status', 'delta', 'delta', 'entry', 'status']);
    const view = await buddy.view('r', 'backend');
    expect(view).toMatchObject({ status: 'idle', done: false, entries: [{ kind: 'buddy', id: 'e1', text: 'Hi: this PR adds discounts.' }] });
    await buddy.start('r', 'backend');
    await buddy.idle('r', 'backend');
    expect(agent.turns).toHaveLength(1);
  });

  it('sends a message with what it is about and the fix list, resuming the session', async () => {
    const { buddy, agent } = setup(says('Hi.'), says('Yes, it is.'));
    await buddy.start('r', 'backend');
    await buddy.idle('r', 'backend');
    const sent = await buddy.send('r', 'backend', ' Is this safe? ', { file: 'src/orders/orders.service.ts', symbol: 'src/orders/orders.service.ts#OrdersService.create' });
    expect(sent?.kind).toBe('accepted');
    expect(await buddy.send('r', 'backend', 'again', undefined)).toEqual({ kind: 'busy' });
    await buddy.idle('r', 'backend');
    const turn = agent.turns[1];
    expect(turn?.sessionId).toBe('s1');
    expect(turn?.prompt).not.toContain('## The PR');
    expect(turn?.prompt).toContain('- Symbol: OrdersService.create (method, modified, lines 20–30), made by build:02/implement');
    expect(turn?.prompt).toContain('## Their message\nIs this safe?');
    expect(turn?.recap).toContain('- You: Hi.');
    expect((await buddy.view('r', 'backend'))?.entries.map(e => e.kind)).toEqual(['buddy', 'user', 'buddy']);
    expect(await buddy.send('r', 'backend', '  ', undefined)).toEqual({ kind: 'empty' });
    expect((await buddy.view('r', 'backend'))?.entries.find(e => e.kind === 'user')).not.toHaveProperty('voice');
    await buddy.send('r', 'backend', 'said out loud', undefined, true);
    expect((await buddy.view('r', 'backend'))?.entries.filter(e => e.kind === 'user').at(-1)).toMatchObject({ text: 'said out loud', voice: true });
    await buddy.idle('r', 'backend');
  });

  it('reads a PR against the base shown, one session for every base: a switch adds a note and the PR against the new base', async () => {
    const asked: (string | undefined)[] = [];
    const byBase = (base: string | undefined): PrReview => {
      const review = prReview();
      const parent = base === 'parent';
      return { ...review, summary: { ...review.summary, resolvedBase: parent ? { asked: 'parent', used: 'parent', sha: 'p'.repeat(40), label: 'vs patch branch' } : { asked: 'run', used: 'run', sha: 'b'.repeat(40), label: 'vs main' } } };
    };
    const prs: BuddyPrSource = {
      ...source(),
      review: (_runId, _repo, base) => {
        asked.push(base);
        return Promise.resolve(byBase(base));
      },
    };
    const agent = new FakeBuddyAgent(says('Hi.'), says('Same.'), says('Now smaller.'), says('Logged.'));
    const buddy = new ReviewBuddy(prs, agent, new MemoryBuddyLogStore(), new Checkouts(), () => new Date('2026-12-28T10:00:00Z'));
    await buddy.start('r', 'backend', 'parent');
    await buddy.idle('r', 'backend');
    expect(agent.turns[0]?.prompt).toContain('Compared vs patch branch.');
    await buddy.send('r', 'backend', 'and now?', undefined, false, 'parent');
    await buddy.idle('r', 'backend');
    expect(agent.turns[1]?.prompt).not.toContain('switched the comparison');
    await buddy.send('r', 'backend', 'vs main?', undefined, false, 'run');
    await buddy.idle('r', 'backend');
    const switched = agent.turns[2];
    expect(switched?.sessionId).toBe('s1');
    expect(switched?.prompt).toContain('## They switched the comparison: now comparing vs main');
    expect(switched?.prompt).toContain('## The PR: repo backend, run r');
    // A request without a base (a fix card, an edit) reads the PR against the base last shown.
    await buddy.send('r', 'backend', 'ok', undefined);
    await buddy.idle('r', 'backend');
    expect(asked.at(-1)).toBe('run');
    expect(agent.turns[3]?.prompt).not.toContain('switched the comparison');
    expect(asked).toContain('parent');
  });

  it('restates the base with its digest once after a restart, when it doesn\'t know which one its prompts last described', async () => {
    const store = new MemoryBuddyLogStore();
    const first = new ReviewBuddy(source(), new FakeBuddyAgent(says('Hi.')), store, new Checkouts(), () => new Date('2026-12-28T10:00:00Z'));
    await first.start('r', 'backend');
    await first.idle('r', 'backend');
    await first.close();
    const agent = new FakeBuddyAgent(says('Back.'));
    const second = new ReviewBuddy(source(), agent, store, new Checkouts(), () => new Date('2026-12-28T10:00:00Z'));
    await second.send('r', 'backend', 'still there?', undefined);
    await second.idle('r', 'backend');
    // The resumed session may have seen the other base's diff: the PR against this one goes in again.
    expect(agent.turns[0]?.prompt).toContain('## The comparison: vs main\nThe review server restarted.');
    expect(agent.turns[0]?.prompt).toContain('## The PR: repo backend, run r');
    expect(agent.turns[0]?.prompt).not.toContain('switched the comparison');
  });

  it('reads the user\'s dyffle comments: in the greeting, again only once they changed, and a comment a message is about', async () => {
    COMMENTS.set('backend', { text: "The user's review comments in the diff view (1 line comment):\n- [c1] src/a.ts line 3 on `x`: Why?", count: 1 });
    const { buddy, agent } = setup(says('Hi.'), says('Because.'), says('Sure.'), says('Fine.'));
    const frames: string[] = [];
    await buddy.subscribe('r', 'backend', frame => frames.push(frame.type === 'comments' ? `comments:${frame.count}` : frame.type));
    expect((await buddy.view('r', 'backend'))?.comments).toBe(1);
    await buddy.start('r', 'backend');
    await buddy.idle('r', 'backend');
    expect(agent.turns[0]?.prompt).toContain('## Their comments so far\nThe user\'s review comments in the diff view (1 line comment):\n- [c1] src/a.ts line 3');
    expect(agent.turns[0]?.systemPrompt).toContain('A user\'s comment can become a fix');

    await buddy.send('r', 'backend', 'What about this?', { comment: 'c1' });
    await buddy.idle('r', 'backend');
    expect(agent.turns[1]?.prompt).not.toContain('## Their review comments');
    expect(agent.turns[1]?.prompt).toContain('## The message is about\n- Their comment [c1] src/a.ts line 3 on `x`: Why?');

    // Saved mid-session in dyffle's page: the count streams at once, the text goes with the next turn.
    COMMENTS.set('backend', { text: "The user's review comments in the diff view (2 line comments):\n- [c1] src/a.ts line 3 on `x`: Why?\n- [c2] src/b.ts line 1: Rename", count: 2 });
    await buddy.commentsChanged('r', 'backend');
    expect(frames).toContain('comments:2');
    await buddy.send('r', 'backend', 'And now?', undefined);
    await buddy.idle('r', 'backend');
    expect(agent.turns[2]?.prompt).toContain('## Their review comments (changed since you last read them)');
    expect(agent.turns[2]?.prompt).toContain('[c2] src/b.ts line 1: Rename');

    COMMENTS.delete('backend');
    await buddy.send('r', 'backend', 'Gone?', { comment: 'c2' });
    await buddy.idle('r', 'backend');
    expect(agent.turns[3]?.prompt).toContain('- None now: they removed the ones you read before.');
    expect(agent.turns[3]?.prompt).toContain('- Their comment [c2], which is no longer in their review.');
  });

  it('shows a proposal as a card between the text around it; Log fix makes it a fix with its step, and the agent hears it', async () => {
    const { buddy, agent, store } = setup(proposing, says('Noted.'));
    await buddy.send('r', 'backend', 'Anything wrong?', undefined);
    await buddy.idle('r', 'backend');
    const view = await buddy.view('r', 'backend');
    expect(view?.entries.map(e => e.kind)).toEqual(['user', 'buddy', 'proposal', 'buddy']);
    expect(view?.fixes).toEqual([]);
    const decided = await buddy.decide('r', 'backend', 'p1', 'log');
    expect(decided?.kind).toBe('ok');
    const after = await buddy.view('r', 'backend');
    expect(after?.fixes).toMatchObject([{ id: 'f1', ...DRAFT, steps: [{ path: 'build/02-b/implement', label: 'build:02/implement' }] }]);
    expect(after?.entries[2]).toMatchObject({ kind: 'proposal', state: 'logged', fixId: 'f1' });
    expect(await buddy.decide('r', 'backend', 'p1', 'decline')).toEqual({ kind: 'rejected', message: 'proposal p1 is already logged' });
    await buddy.send('r', 'backend', 'next', undefined);
    await buddy.idle('r', 'backend');
    expect(agent.turns[1]?.prompt).toContain('- The user pressed Log fix on p1: it is fix #1.');
    expect(agent.turns[1]?.prompt).toContain('1. [must] `src/orders/orders.service.ts` · `OrdersService.create`: It skips the discount → Call DiscountService.apply');
    const saved = store.logs.get('r/backend');
    expect(saved?.fixes.fixes).toHaveLength(1);
    expect(saved?.conversation.sessionId).toBe('s1');
  });

  it('No change declines a card and keeps the list empty', async () => {
    const { buddy } = setup(proposing);
    await buddy.send('r', 'backend', 'Anything wrong?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.decide('r', 'backend', 'p1', 'decline');
    const view = await buddy.view('r', 'backend');
    expect(view?.fixes).toEqual([]);
    expect(view?.entries[2]).toMatchObject({ kind: 'proposal', state: 'declined' });
  });

  it('log_fix logs a card or a fix the user agreed to in words, and refuses bad input as text', async () => {
    const answers: string[] = [];
    const { buddy } = setup(proposing, async (_turn, _sink, tools) => {
      answers.push(await tools.logFix({ proposal: 'p1' }));
      answers.push(await tools.logFix({ draft: { problem: 'Typo', fix: 'Spell it right', priority: 'nice' } }));
      answers.push(await tools.logFix({}));
      answers.push(await tools.logFix({ proposal: 'p9' }));
      return { ok: true };
    });
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.send('r', 'backend', 'yes log it, and the typo', undefined);
    await buddy.idle('r', 'backend');
    expect(answers).toEqual(['Logged as fix #1.', 'Logged as fix #2.', 'Not done: pass the proposal id, or the fix with its problem, fix and priority.', 'Not done: no proposal p9.']);
    const view = await buddy.view('r', 'backend');
    expect(view?.fixes.map(f => f.id)).toEqual(['f1', 'f2']);
    expect(view?.entries.at(-1)).toMatchObject({ kind: 'note', text: 'Logged fix #2: Whole PR' });
  });

  it('finish_review drops pending cards and marks the review done; a new message reopens it', async () => {
    const { buddy, agent } = setup(proposing, async (_turn, _sink, tools) => {
      await tools.finishReview('Two problems, one fix.');
      return { ok: true };
    });
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.send('r', 'backend', 'done', undefined);
    await buddy.idle('r', 'backend');
    const view = await buddy.view('r', 'backend');
    expect(view?.done).toBe(true);
    expect(view?.entries.at(-1)).toMatchObject({ kind: 'done', summary: 'Two problems, one fix.' });
    expect(view?.entries.find(e => e.kind === 'proposal')).toMatchObject({ state: 'declined' });
    await buddy.send('r', 'backend', 'one more thing', undefined);
    expect((await buddy.view('r', 'backend'))?.done).toBe(false);
    await buddy.idle('r', 'backend');
    expect(agent.turns[2]?.prompt).toContain('you finished the review before; this message reopens it');
  });

  it('Finish review finishes without the model: it stops a running turn, declines pending cards and shows the list once', async () => {
    let release: () => void = () => undefined;
    const hanging: BuddyScript = (_turn, _sink, _tools, signal) => new Promise(resolve => {
      release = () => resolve({ ok: false, error: 'stopped' });
      signal.addEventListener('abort', () => release(), { once: true });
    });
    const { buddy, agent } = setup(proposing, hanging);
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.decide('r', 'backend', 'p1', 'log');
    await buddy.send('r', 'backend', 'and this?', undefined);
    const finished = await buddy.finish('r', 'backend');
    expect(finished).toMatchObject({ kind: 'ok', view: { done: true, status: 'idle' } });
    let view = await buddy.view('r', 'backend');
    expect(view?.entries.at(-1)).toMatchObject({ kind: 'done', summary: 'Review finished with 1 fix (1 must).' });
    expect(await buddy.finish('r', 'backend')).toMatchObject({ kind: 'ok' });
    expect((await buddy.view('r', 'backend'))?.entries.filter(e => e.kind === 'done')).toHaveLength(1);
    // Reopen and finish again: still one done entry, the earlier one is a short note.
    await buddy.send('r', 'backend', 'one more', undefined);
    await buddy.idle('r', 'backend');
    await buddy.finish('r', 'backend');
    view = await buddy.view('r', 'backend');
    expect(view?.entries.filter(e => e.kind === 'done')).toHaveLength(1);
    expect(view?.entries.some(e => e.kind === 'note' && e.text.startsWith('Finished the review earlier'))).toBe(true);
    expect(agent.turns.at(-1)?.prompt).toBeDefined();
  });

  it('Finish review declines a pending card, and the agent hears that the user finished', async () => {
    const { buddy, agent } = setup(proposing, says('ok'));
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.finish('r', 'backend');
    const view = await buddy.view('r', 'backend');
    expect(view).toMatchObject({ done: true, fixes: [] });
    expect(view?.entries.find(e => e.kind === 'proposal')).toMatchObject({ state: 'declined' });
    expect(view?.entries.at(-1)).toMatchObject({ kind: 'done', summary: 'Review finished: no fixes.' });
    expect(await buddy.finish('x', 'backend')).toBeUndefined();
    await buddy.send('r', 'backend', 'wait', undefined);
    await buddy.idle('r', 'backend');
    expect(agent.turns[1]?.prompt).toContain('The user pressed Finish review');
  });

  it('gathers every PR\'s fix list of the run, a section per PR, and says which reviews are not finished', async () => {
    const { buddy } = setup(proposing, proposing);
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.decide('r', 'backend', 'p1', 'log');
    await buddy.finish('r', 'backend');
    await buddy.send('r', 'frontend', 'Anything?', undefined);
    await buddy.idle('r', 'frontend');
    await buddy.decide('r', 'frontend', 'p1', 'log');
    const all = await buddy.runFixes('r');
    expect(all?.prs.map(r => [r.pr, r.repo, r.fixes.length, r.done, r.started])).toEqual([['backend', 'backend', 1, true, true], ['frontend', 'frontend', 1, false, true]]);
    expect(all?.markdown).toContain('# Fixes: run r');
    expect(all?.markdown).toContain('2 fixes from the review of 2 PRs.');
    expect(all?.markdown).toContain('Not finished yet: the review of frontend.');
    expect(all?.markdown).toContain('## PR backend\n\n### Must fix\n\n#### 1. `src/orders/orders.service.ts` · `OrdersService.create`');
    expect(all?.markdown).toContain('## PR frontend');
    expect(all?.suggestedPipeline).toBeUndefined();
    expect(await buddy.runFixes('nope')).toBeUndefined();
  });

  it('puts every started step\'s fix list before the PRs, and leaves out a step whose buddy never started', async () => {
    const { buddy, store } = setup();
    const step = { path: 'build/02-api/implement', label: 'build:02/implement' };
    const fix = { id: 'f1', pr: '', repo: '', output: 'summary', problem: 'Vague', fix: 'Name the files', priority: 'must', steps: [step], createdAt: 'now', updatedAt: 'now' } as const;
    await store.saveConversation('r', '~steps/build/02-api/implement', { entries: [{ id: 'e1', kind: 'user', text: 'Hm', at: 'now' } as never] });
    await store.saveFixes('r', '~steps/build/02-api/implement', { fixes: [fix], done: false, nextFix: 2 });
    await store.saveFixes('r', '~steps/scope', { fixes: [], done: false, nextFix: 1 });
    const all = await buddy.runFixes('r');
    expect(all?.steps).toEqual([{ ...step, fixes: [fix], done: false, started: true }]);
    expect(all?.markdown).toContain('1 fix from the review of 1 step.');
    expect(all?.markdown).toContain('Not finished yet: the review of step build:02/implement, backend, frontend.');
    expect(all?.markdown).toContain('## Step build:02/implement\n\n### Must fix\n\n#### 1. output `summary`');
  });

  it('logs a card once: Log fix again and the agent logging it after the user answer the same fix', async () => {
    const answers: string[] = [];
    const { buddy } = setup(proposing, async (_turn, _sink, tools) => {
      answers.push(await tools.logFix({ proposal: 'p1' }));
      answers.push(await tools.logFix({ draft: DRAFT }));
      return { ok: true };
    });
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    expect(await buddy.decide('r', 'backend', 'p1', 'log')).toMatchObject({ kind: 'ok' });
    expect(await buddy.decide('r', 'backend', 'p1', 'log')).toMatchObject({ kind: 'ok', view: { fixes: [{ id: 'f1' }] } });
    await buddy.send('r', 'backend', 'yes log it', undefined);
    await buddy.idle('r', 'backend');
    expect(answers).toEqual(['Logged as fix #1.', 'Not done: that is already fix #1.']);
    expect((await buddy.view('r', 'backend'))?.fixes).toHaveLength(1);
  });

  it('refuses to propose a twin of a logged fix, so no card appears whose Log fix would fail', async () => {
    const answers: string[] = [];
    const { buddy } = setup(proposing, async (_turn, _sink, tools) => {
      answers.push(await tools.proposeFix(DRAFT));
      return { ok: true };
    });
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.decide('r', 'backend', 'p1', 'log');
    await buddy.send('r', 'backend', 'And now?', undefined);
    await buddy.idle('r', 'backend');
    expect(answers).toEqual(['Not done: that is already fix #1.']);
    expect((await buddy.view('r', 'backend'))?.entries.filter(e => e.kind === 'proposal')).toHaveLength(1);
  });

  it('edits and removes fixes, finding the steps again when the location moves, and tells the agent', async () => {
    const { buddy, agent } = setup(proposing);
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.decide('r', 'backend', 'p1', 'log');
    const edited = await buddy.updateFix('r', 'backend', 'f1', { priority: 'nice', symbol: null });
    expect(edited?.kind === 'ok' ? edited.view.fixes[0] : undefined).toMatchObject({ priority: 'nice', steps: [{ path: 'build/01-a/implement' }, { path: 'build/02-b/implement' }] });
    expect(edited?.kind === 'ok' ? edited.view.fixes[0]?.symbol : 'x').toBeUndefined();
    expect(await buddy.updateFix('r', 'backend', 'f1', { problem: ' ' })).toEqual({ kind: 'rejected', message: 'a fix needs a problem: what is wrong' });
    expect((await buddy.removeFix('r', 'backend', 'f1'))?.kind).toBe('ok');
    expect(await buddy.removeFix('r', 'backend', 'f1')).toEqual({ kind: 'rejected', message: 'no fix f1' });
    await buddy.send('r', 'backend', 'next', undefined);
    await buddy.idle('r', 'backend');
    expect(agent.turns[1]?.prompt).toContain('The user edited fix #1');
    expect(agent.turns[1]?.prompt).toContain('The user removed fix #1 (It skips the discount)');
  });

  it('reports a failed turn as error and keeps the notes for the next one', async () => {
    const { buddy, agent } = setup(proposing, () => Promise.resolve({ ok: false, error: 'rate limited' }));
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.decide('r', 'backend', 'p1', 'decline');
    await buddy.send('r', 'backend', 'hm', undefined);
    await buddy.idle('r', 'backend');
    expect(await buddy.view('r', 'backend')).toMatchObject({ status: 'error', error: 'rate limited' });
    await buddy.send('r', 'backend', 'again', undefined);
    await buddy.idle('r', 'backend');
    expect(agent.turns[2]?.prompt).toContain('No change on p1');
    expect((await buddy.view('r', 'backend'))?.status).toBe('idle');
  });

  it('stops a running turn, keeping the text so far', async () => {
    const { buddy } = setup((_turn, sink, _tools, signal) => new Promise(resolve => {
      sink.text('Let me look');
      signal.addEventListener('abort', () => resolve({ ok: false, error: 'stopped' }));
    }));
    await buddy.send('r', 'backend', 'Look at it', undefined);
    expect((await buddy.view('r', 'backend'))?.status).toBe('streaming');
    const stopped = await buddy.stop('r', 'backend');
    expect(stopped).toMatchObject({ status: 'idle' });
    expect(stopped?.entries.at(-1)).toMatchObject({ kind: 'buddy', text: 'Let me look' });
  });

  it('resumes from what was saved, with fresh ids after the saved ones', async () => {
    const { buddy, store, agent } = setup(proposing);
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.decide('r', 'backend', 'p1', 'log');
    await buddy.idle('r', 'backend');
    const again = new ReviewBuddy(source(), agent.then(async (_turn, _sink, tools) => {
      await tools.proposeFix({ ...DRAFT, problem: 'Another problem in the same place.' });
      return { ok: true, sessionId: 's1' };
    }), store, new Checkouts());
    expect((await again.view('r', 'backend'))?.fixes).toHaveLength(1);
    await again.send('r', 'backend', 'More?', undefined);
    await again.idle('r', 'backend');
    const view = await again.view('r', 'backend');
    expect(view?.entries.filter(e => e.kind === 'proposal').map(e => e.id)).toEqual(['p1', 'p2']);
    expect(new Set(view?.entries.map(e => e.id)).size).toBe(view?.entries.length);
    expect(agent.turns.at(-1)?.sessionId).toBe('s1');
  });

  it('closes: stops turns and removes the checkouts', async () => {
    const { buddy, checkouts } = setup((_turn, _sink, _tools, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ ok: false, error: 'stopped' }));
    }));
    await buddy.send('r', 'backend', 'Look', undefined);
    await buddy.close();
    expect(checkouts.closed).toBe(true);
  });

  it('keeps a PR\'s buddy when its id changes from `<repo>` to `<repo>:<n>` (its first slice branch), under its key', async () => {
    let sliced = false;
    const named = (): { id: string; key: string; repo: string; repoDir: string; title: string } => sliced
      ? { id: 'backend:1', key: 'backend', repo: 'backend', repoDir: '/src/backend', title: 'backend · 1. Model' }
      : { id: 'backend', key: 'backend', repo: 'backend', repoDir: '/src/backend', title: 'backend' };
    const store = new MemoryBuddyLogStore();
    const buddy = new ReviewBuddy({
      review: () => Promise.resolve(prReview()),
      pr: (_runId, id) => Promise.resolve(id === 'backend' || (sliced && id === 'backend:1') ? named() : undefined),
      prs: () => Promise.resolve([named().id]),
      comments: () => ({ text: '', count: 0 }),
    }, new FakeBuddyAgent(proposing), store, new Checkouts());
    await buddy.send('r', 'backend', 'Anything?', undefined);
    await buddy.idle('r', 'backend');
    await buddy.decide('r', 'backend', 'p1', 'log');
    sliced = true;
    const view = await buddy.view('r', 'backend:1');
    expect(view).toMatchObject({ pr: 'backend:1', repo: 'backend', title: 'backend · 1. Model' });
    expect(view?.fixes.map(f => [f.id, f.pr, f.repo])).toEqual([['f1', 'backend:1', 'backend']]);
    expect((await buddy.view('r', 'backend'))?.pr).toBe('backend:1');
    await buddy.idle('r', 'backend:1');
    expect([...store.logs.keys()]).toEqual(['r/backend']);
    expect(store.logs.get('r/backend')?.fixes.fixes[0]?.pr).toBe('backend:1');
    expect((await buddy.runFixes('r'))?.markdown).toContain('## PR backend · 1. Model');
  });

  it('knows the run\'s pipeline: its digest in the greeting, its snapshot, inputs and outputs readable, a step\'s transcript on demand', async () => {
    const fixture = await pipelineFixture({ plan: [{ type: 'message', role: 'assistant', text: 'Planned it.' }] });
    try {
      const pipelines = new RunPipelines(fixture.runEngine);
      let transcript = '';
      const agent = new FakeBuddyAgent(says('Hi.'), async (_turn, _sink, tools) => {
        transcript = await tools.stepTranscript('plan');
        return { ok: true, sessionId: 's1' };
      });
      const buddy = new ReviewBuddy({ ...source(), pipelines }, agent, new MemoryBuddyLogStore(), new Checkouts());
      await buddy.start('r', 'backend');
      await buddy.idle('r', 'backend');
      expect(agent.turns[0]?.prompt).toContain('## The pipeline: feature');
      expect(agent.turns[0]?.prompt).toContain('one line on the pipeline');
      expect(agent.turns[0]?.recap).toContain('## The pipeline: feature');
      expect(agent.turns[0]?.readRoots).toContain(fixture.snapshotDir);
      await buddy.send('r', 'backend', 'Which step did this?', undefined);
      await buddy.idle('r', 'backend');
      expect(transcript).toBe('[assistant] Planned it.');
    } finally {
      await fixture.remove();
    }
  });
  it('proposes, logs and edits a pipeline fix only when its diff applies to the snapshot and the pipeline stays valid', async () => {
    const fixture = await pipelineFixture();
    try {
      const pipelines = new RunPipelines(fixture.runEngine);
      const pipelineFixes = new SuggestedPipelines(fixture.engine, fixture.projectDir);
      const change = { target: 'context/rules.md', step: 'implement', diff: '--- a/context/rules.md\n+++ b/context/rules.md\n@@ -1,2 +1,3 @@\n Rule one.\n Rule two.\n+Rule three: lint.\n' };
      const draft = { kind: 'pipeline', pipeline: change, problem: 'Nothing asks for lint', fix: 'Add a lint rule', priority: 'must' } as const;
      const answers: string[] = [];
      const agent = new FakeBuddyAgent(async (_turn, _sink, tools) => {
        answers.push(await tools.proposeFix({ ...draft, pipeline: { ...change, diff: change.diff.replace(' Rule two.', ' Rule 2.') } }));
        answers.push(await tools.proposeFix(draft));
        return { ok: true, sessionId: 's1' };
      }, says('Noted.'));
      const buddy = new ReviewBuddy({ ...source(), pipelines, pipelineFixes }, agent, new MemoryBuddyLogStore(), new Checkouts());
      await buddy.send('r', 'backend', 'Where could this be caught?', undefined);
      await buddy.idle('r', 'backend');
      expect(answers[0]).toMatch(/^Not done: the diff does not apply to the run's pipeline: hunk 1/);
      expect(answers[1]).toMatch(/^Proposed as p1\./);
      expect((await buddy.decide('r', 'backend', 'p1', 'log'))?.kind).toBe('ok');
      const view = await buddy.view('r', 'backend');
      expect(view?.fixes).toMatchObject([{ id: 'f1', kind: 'pipeline', pipeline: change, steps: [{ path: 'build', label: 'build' }] }]);
      expect(await buddy.updateFix('r', 'backend', 'f1', { pipeline: { step: 'nope' } })).toMatchObject({ kind: 'rejected', message: expect.stringMatching(/no step `nope`/) as unknown });
      expect(await buddy.updateFix('r', 'backend', 'f1', { pipeline: { step: 'plan' } })).toMatchObject({ kind: 'ok' });
      expect((await buddy.view('r', 'backend'))?.fixes[0]?.pipeline?.step).toBe('plan');
    } finally {
      await fixture.remove();
    }
  });

  it('ties a pipeline fix saved before fixes named their steps (a legacy `fixes.json` with `steps: []`) to the step it changes', async () => {
    const fixture = await pipelineFixture();
    const dir = await mkdtemp(join(tmpdir(), 'limnos-legacy-fixes-'));
    try {
      const store = new FileBuddyLogStore(dir);
      const change = { target: 'context/rules.md', step: 'implement', diff: '@@ -1 +1 @@\n-a\n+b\n' };
      await mkdir(store.folder('r', 'backend'), { recursive: true });
      await writeFile(join(store.folder('r', 'backend'), 'fixes.json'), JSON.stringify({
        formatVersion: 1, runId: 'r', pr: 'backend', repo: 'backend', title: 'backend', done: true, nextFix: 2,
        fixes: [{ id: 'f1', pr: 'backend', repo: 'backend', kind: 'pipeline', pipeline: change, problem: 'p', fix: 'f', priority: 'must', steps: [], createdAt: 't', updatedAt: 't' }],
      }));
      const buddy = new ReviewBuddy({ ...source(), pipelines: new RunPipelines(fixture.runEngine) }, new FakeBuddyAgent(says('Hi.')), store, new Checkouts());
      expect((await buddy.view('r', 'backend'))?.fixes[0]?.steps).toEqual([{ path: 'build', label: 'build' }]);
      expect((await buddy.runFixes('r'))?.prs[0]?.fixes[0]?.steps).toEqual([{ path: 'build', label: 'build' }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await fixture.remove();
    }
  });

  it('builds the suggested pipeline from every PR\'s pipeline fixes, in PR order, for Rerun with fixes', async () => {
    const fixture = await pipelineFixture();
    try {
      const pipelines = new RunPipelines(fixture.runEngine);
      const pipelineFixes = new SuggestedPipelines(fixture.engine, fixture.projectDir);
      const change = { target: 'context/rules.md', step: 'implement', diff: '--- a/context/rules.md\n+++ b/context/rules.md\n@@ -1,2 +1,3 @@\n Rule one.\n Rule two.\n+Rule three: lint.\n' };
      const agent = new FakeBuddyAgent(async (_turn, _sink, tools) => {
        await tools.proposeFix({ kind: 'pipeline', pipeline: change, problem: 'Nothing asks for lint', fix: 'Add a lint rule', priority: 'must' });
        return { ok: true };
      }, says('ok'));
      const buddy = new ReviewBuddy({ ...source(), pipelines, pipelineFixes }, agent, new MemoryBuddyLogStore(), new Checkouts());
      await buddy.send('r', 'backend', 'propose it', undefined);
      await buddy.idle('r', 'backend');
      expect((await buddy.runFixes('r'))?.suggestedPipeline).toBeUndefined();
      await buddy.decide('r', 'backend', 'p1', 'log');
      const all = await buddy.runFixes('r');
      expect(all?.suggestedPipeline).toMatchObject({ dir: '.limnos/reviews/r/suggested-pipeline', fixes: 1, steps: ['build'] });
      expect(all?.suggestedPipeline?.error).toBeUndefined();
      expect(all?.suggestedPipeline?.diff).toContain('+Rule three: lint.');
    } finally {
      await fixture.remove();
    }
  });

  it('says why there is no suggested pipeline when a pipeline fix was logged but the run\'s pipeline can\'t be read', async () => {
    const fixture = await pipelineFixture();
    const real = new RunPipelines(fixture.runEngine);
    let readable = true;
    const pipelines = { load: (runId: string) => readable ? real.load(runId) : Promise.reject(new Error('gone')), readRoots: real.readRoots.bind(real), transcript: real.transcript.bind(real) };
    const pipelineFixes = { check: () => Promise.resolve(), build: () => Promise.reject(new Error('unused')), saveToProject: () => Promise.reject(new Error('unused')) };
    const agent = new FakeBuddyAgent(async (_turn, _sink, tools) => {
      await tools.proposeFix({ kind: 'pipeline', pipeline: { target: 'pipeline.yaml', step: 'plan', diff: '@@ -1 +1 @@\n-a\n+b\n' }, problem: 'p', fix: 'f', priority: 'nice' });
      return { ok: true };
    }, says('ok'));
    const buddy = new ReviewBuddy({ ...source(), pipelines, pipelineFixes }, agent, new MemoryBuddyLogStore(), new Checkouts());
    await buddy.send('r', 'backend', 'propose it', undefined);
    await buddy.idle('r', 'backend');
    await buddy.decide('r', 'backend', 'p1', 'log');
    readable = false;
    expect((await buddy.runFixes('r'))?.suggestedPipeline).toEqual({ dir: '', fixes: 1, steps: [], diff: '', error: 'the run\'s pipeline is not available, so its pipeline fixes can\'t be applied' });
    await fixture.remove();
  });

  it('refuses Log fix on a pipeline card that no longer checks out, shows why on the card and tells the agent', async () => {
    const draft = { kind: 'pipeline', pipeline: { target: 'pipeline.yaml', step: 'plan', diff: '@@ -1 +1 @@\n-a\n+b\n' }, problem: 'p', fix: 'f', priority: 'nice' } as const;
    let valid = true;
    const fixture = await pipelineFixture();
    const pipelines = new RunPipelines(fixture.runEngine);
    const pipelineFixes = {
      check: () => valid ? Promise.resolve() : Promise.reject(new FixRejected('the pipeline would not be valid: x')),
      build: () => Promise.reject(new Error('unused')),
      saveToProject: () => Promise.reject(new Error('unused')),
    };
    const agent = new FakeBuddyAgent(async (_turn, _sink, tools) => {
      await tools.proposeFix(draft);
      return { ok: true };
    }, says('ok'));
    const buddy = new ReviewBuddy({ ...source(), pipelines, pipelineFixes }, agent, new MemoryBuddyLogStore(), new Checkouts());
    await buddy.send('r', 'backend', 'propose it', undefined);
    await buddy.idle('r', 'backend');
    valid = false;
    expect(await buddy.decide('r', 'backend', 'p1', 'log')).toEqual({ kind: 'rejected', message: 'the pipeline would not be valid: x' });
    const view = await buddy.view('r', 'backend');
    expect(view?.fixes).toEqual([]);
    expect(view?.entries.find(e => e.kind === 'proposal')).toMatchObject({ state: 'pending', error: 'the pipeline would not be valid: x' });
    await buddy.send('r', 'backend', 'next', undefined);
    await buddy.idle('r', 'backend');
    expect(agent.turns[1]?.prompt).toContain('The user pressed Log fix on p1, but it was refused: the pipeline would not be valid: x.');
    await fixture.remove();
  });

  it('runs a step\'s buddy on its outputs, and ties its output and pipeline fixes to the step for Rerun with fixes', async () => {
    const fixture = await pipelineFixture();
    try {
      const path = 'build/02-api/implement';
      const node: StepProvenance = {
        runId: 'r', path, label: 'build:02/implement', kind: 'agent', status: 'succeeded', context: [], transcript: path,
        outputs: [{ name: 'summary', type: 'md', readers: [] }],
      };
      const steps: BuddyStepSource = {
        steps: {
          node: (runId, at) => Promise.resolve(runId === 'r' && at === path ? node : undefined),
          output: (runId, at, name) => Promise.resolve(runId === 'r' && at === path && name === 'summary' ? { text: 'Built the API.', type: 'md', hash: 'h1' } : undefined),
        },
        reviews: {
          read: (_runId, at) => Promise.resolve({ path: at, comments: [], overall: '', viewed: [] }),
          promptText: () => Promise.resolve(''),
        },
        repos: () => Promise.resolve(['/src/backend']),
      };
      const pipelines = new RunPipelines(fixture.runEngine);
      const pipelineFixes = new SuggestedPipelines(fixture.engine, fixture.projectDir);
      const change = { target: 'context/implement.md', step: 'implement', diff: '--- a/context/implement.md\n+++ b/context/implement.md\n@@ -1,2 +1,3 @@\n Implement the slice.\n Write tests.\n+List the files you changed.\n' };
      const answers: string[] = [];
      const agent = new FakeBuddyAgent(says('Hi: this step built the API.'), async (_turn, _sink, tools) => {
        answers.push(await tools.logFix({ draft: { output: 'summary', problem: 'Vague', fix: 'Name the files', priority: 'must' } }));
        answers.push(await tools.logFix({ draft: { kind: 'pipeline', pipeline: change, problem: 'It never lists files', fix: 'Ask for the files', priority: 'nice' } }));
        return { ok: true, sessionId: 's1' };
      });
      const store = new MemoryBuddyLogStore();
      const buddy = new ReviewBuddy({ ...source(), pipelines, pipelineFixes }, agent, store, new Checkouts(), () => new Date('2026-12-28T10:00:00Z'), steps);
      const key = `~steps/${path}`;
      expect(await buddy.start('r', '~steps/plan')).toBeUndefined();
      expect((await buddy.start('r', key))?.subject).toEqual({ kind: 'step', path, label: 'build:02/implement' });
      await buddy.idle('r', key);
      expect(agent.turns[0]?.systemPrompt).toBe(STEP_BUDDY_SYSTEM_PROMPT);
      expect(agent.turns[0]?.prompt).toContain('Built the API.');
      expect(agent.turns[0]?.cwd).toBe(fixture.snapshotDir);
      expect(agent.turns[0]?.readRoots).toContain('/src/backend');
      expect((await buddy.send('r', key, 'Is the summary clear?', { output: 'summary' }))?.kind).toBe('accepted');
      await buddy.idle('r', key);
      expect(answers).toEqual(['Logged as fix #1.', 'Logged as fix #2.']);
      const view = await buddy.view('r', key);
      expect(view?.fixes).toMatchObject([
        { id: 'f1', pr: '', repo: '', output: 'summary', steps: [{ path, label: 'build:02/implement' }] },
        { id: 'f2', kind: 'pipeline', pipeline: change, steps: [{ path: 'build', label: 'build' }] },
      ]);
      const all = await buddy.runFixes('r');
      expect(all?.steps).toMatchObject([{ path, label: 'build:02/implement', done: false, started: true, fixes: [{ id: 'f1' }, { id: 'f2' }] }]);
      expect(all?.markdown).toContain('## Step build:02/implement');
      expect(all?.suggestedPipeline).toMatchObject({ fixes: 1 });
      expect(all?.suggestedPipeline).not.toHaveProperty('error');
    } finally {
      await fixture.remove();
    }
  });
  it('streams a step\'s output review in a `comments` frame when it changed, so another tab sees it', async () => {
    const path = 'scope';
    const node: StepProvenance = { runId: 'r', path, label: 'scope', kind: 'agent', status: 'succeeded', context: [], transcript: path, outputs: [{ name: 'summary', type: 'md', readers: [] }] };
    let review: OutputReview = { path, comments: [], overall: '', viewed: [] };
    const steps: BuddyStepSource = {
      steps: {
        node: (runId, at) => Promise.resolve(runId === 'r' && at === path ? node : undefined),
        output: () => Promise.resolve({ text: 'Scope.', type: 'md', hash: 'h1' }),
      },
      reviews: { read: () => Promise.resolve(review), promptText: () => Promise.resolve('') },
      repos: () => Promise.resolve([]),
    };
    const buddy = new ReviewBuddy(source(), new FakeBuddyAgent(says('Hi.')), new MemoryBuddyLogStore(), new Checkouts(), undefined, steps);
    const key = '~steps/scope';
    const frames: BuddyFrame[] = [];
    const followed = await buddy.subscribe('r', key, frame => frames.push(frame));
    expect(followed?.view.subject).toEqual({ kind: 'step', path, label: 'scope' });

    review = { ...review, overall: 'Too broad' };
    await buddy.commentsChanged('r', key);
    expect(frames.filter(frame => frame.type === 'comments')).toEqual([{ type: 'comments', count: 0, review }]);
    // Nothing changed: no frame.
    await buddy.commentsChanged('r', key);
    expect(frames.filter(frame => frame.type === 'comments')).toHaveLength(1);
    followed?.stop();
  });
});
