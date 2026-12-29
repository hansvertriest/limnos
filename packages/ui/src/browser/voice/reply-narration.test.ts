import { describe, expect, it } from 'vitest';
import type { BuddyEntry } from '../../contract/ui-api-contract';
import { announcement, pendingProposal, plainReply, ReplyNarration, segments, speakable, voiceDecision } from './reply-narration';
import type { RundownProgress, RundownSource } from './rundown-feed';

const spoken = (text: string, final: boolean): string[] => segments(text, final).map(s => s.speech).filter(Boolean);
const reply = (id: string, text: string): BuddyEntry => ({ kind: 'buddy', id, at: 't', text });
const card = (id: string, state: 'pending' | 'logged' | 'declined' = 'pending'): BuddyEntry & { kind: 'proposal' } => ({
  kind: 'proposal', id, at: 't', state, draft: { problem: 'InvoiceService.total still calls **priceFor**.', fix: 'Use apply', priority: 'must' },
});

describe('sentence splitting', () => {
  it('gives only complete sentences while the text grows, and the rest once final', () => {
    expect(spoken('Yes. It still calls it, at line 41. No spec cov', false)).toEqual(['Yes.', 'It still calls it, at line 41.']);
    expect(spoken('Yes. It still calls it, at line 41. No spec covers it', true)).toEqual(['Yes.', 'It still calls it, at line 41.', 'No spec covers it']);
  });

  it('keeps list numbers, skips code blocks and reads code spans as their words', () => {
    expect(spoken('1. First thing\n2. Second\n', false)).toEqual(['First thing', 'Second']);
    expect(spoken('Look:\n```ts\nconst a = 1.\n```\nDone.', true)).toEqual(['Look:', 'Done.']);
    expect(spoken('```ts\nconst a = 1;', false)).toEqual([]);
    expect(speakable('Call `priceFor(items)` from **[InvoiceService](src/x.ts)**')).toBe('Call priceFor(items) from InvoiceService');
  });

  it('reads headings, quotes and tables plainly, and drops separators', () => {
    expect(speakable('## Summary')).toBe('Summary');
    expect(speakable('> quoted *word*')).toBe('quoted word');
    expect(speakable('| file | change |')).toBe('file, change');
    expect(speakable('|---|---|')).toBe('');
    expect(speakable('---')).toBe('');
  });

  it('never moves a piece\'s end as text is added', () => {
    const early = segments('One. Two', false).map(s => s.end);
    const later = segments('One. Two. Three.', false).map(s => s.end);
    expect(later.slice(0, early.length)).toEqual(early);
  });
});

describe('ReplyNarration', () => {
  it('says each sentence of a streaming reply once, and the tail when the turn ends', () => {
    const narration = new ReplyNarration();
    expect(narration.next([reply('e1', 'Yes. It still')], 'streaming')).toEqual([{ entryId: 'e1', text: 'Yes.' }]);
    expect(narration.next([reply('e1', 'Yes. It still')], 'streaming')).toEqual([]);
    expect(narration.next([reply('e1', 'Yes. It still calls it. And')], 'streaming')).toEqual([{ entryId: 'e1', text: 'It still calls it.' }]);
    expect(narration.next([reply('e1', 'Yes. It still calls it. And more')], 'idle')).toEqual([{ entryId: 'e1', text: 'And more' }]);
    expect(narration.next([reply('e1', 'Yes. It still calls it. And more')], 'idle')).toEqual([]);
  });

  it('finishes a reply once a later entry exists, and announces a fix card once', () => {
    const narration = new ReplyNarration();
    const entries = [reply('e1', 'Found one. Here'), card('p1')];
    expect(narration.next(entries, 'streaming')).toEqual([
      { entryId: 'e1', text: 'Found one.' }, { entryId: 'e1', text: 'Here' },
      { entryId: 'p1', text: 'Proposed a fix: InvoiceService.total still calls priceFor. Log it, or no change?' },
    ]);
    expect(narration.next([...entries.slice(0, 1), card('p1', 'logged')], 'idle')).toEqual([]);
  });

  it('skips what was there before voice started, and hush drops the rest of a reply', () => {
    const narration = new ReplyNarration();
    narration.skip([reply('old', 'History.'), card('p0')]);
    expect(narration.next([reply('old', 'History. More.'), card('p0')], 'idle')).toEqual([]);
    expect(narration.next([reply('e2', 'One. Two')], 'streaming')).toEqual([{ entryId: 'e2', text: 'One.' }]);
    narration.hush([reply('e2', 'One. Two')]);
    expect(narration.next([reply('e2', 'One. Two. Three.')], 'idle')).toEqual([]);
    expect(narration.next([reply('e2', 'x'), reply('e3', 'New reply.')], 'idle')).toEqual([{ entryId: 'e3', text: 'New reply.' }]);
  });

  it('reads the closing summary, and nothing of user entries or notes', () => {
    const narration = new ReplyNarration();
    expect(narration.next([
      { kind: 'user', id: 'u', at: 't', text: 'I am done.' },
      { kind: 'note', id: 'n', at: 't', text: 'Logged fix #1' },
      { kind: 'done', id: 'd', at: 't', summary: 'Two fixes. Both must.' },
    ], 'idle')).toEqual([{ entryId: 'd', text: 'Two fixes.' }, { entryId: 'd', text: 'Both must.' }]);
  });

  it('words a card without doubled punctuation', () => {
    expect(announcement({ ...card('p'), draft: { problem: 'Rounds twice!', fix: 'x', priority: 'nice' } })).toBe('Proposed a fix: Rounds twice. Log it, or no change?');
  });
});

/** A feed whose rundowns the test writes: `requests` records what was asked. */
class FakeFeed implements RundownSource {
  public readonly requests: { entryId: string; reply: string; asked?: string; earlier?: string }[] = [];
  public readonly rundowns = new Map<string, RundownProgress>();

  public request(entryId: string, replyText: string, asked?: string, earlier?: string): void {
    this.requests.push({ entryId, reply: replyText, ...asked !== undefined ? { asked } : {}, ...earlier !== undefined ? { earlier } : {} });
    this.rundowns.set(entryId, { text: '', state: 'coming' });
  }

  public progress(entryId: string): RundownProgress | undefined {
    return this.rundowns.get(entryId);
  }

  public set(entryId: string, text: string, state: RundownProgress['state'] = 'coming'): void {
    this.rundowns.set(entryId, { text, state });
  }
}

const LONG = '## Findings\n- `OrdersService.create` skips the lock.\n- The retry test is flaky.\n\nShould I propose a fix for the lock?';
const user = (id: string, text: string): BuddyEntry => ({ kind: 'user', id, at: 't', text });

describe('ReplyNarration with rundowns', () => {
  it('says a short, plain reply literally, with no rundown asked', () => {
    const feed = new FakeFeed();
    const narration = new ReplyNarration();
    expect(narration.next([reply('e1', 'Yes, it is safe. Nothing else calls it.')], 'idle', feed)).toEqual([
      { entryId: 'e1', text: 'Yes, it is safe.' }, { entryId: 'e1', text: 'Nothing else calls it.' },
    ]);
    expect(feed.requests).toEqual([]);
  });

  it('knows which replies are short and plain', () => {
    expect(plainReply('Yes. That is it.')).toBe(true);
    expect(plainReply('One. Two. Three.')).toBe(false);
    expect(plainReply('It calls `priceFor`.')).toBe(true);
    expect(plainReply('It calls `priceFor`. That is all.')).toBe(false);
    expect(plainReply('- one thing')).toBe(false);
    expect(plainReply('| a | b |')).toBe(false);
    expect(plainReply('```\nx\n```')).toBe(false);
    expect(plainReply(`${'word '.repeat(80)}.`)).toBe(false);
  });

  it('waits for a reply to be final, then asks its rundown once with the question and what was said before', () => {
    const feed = new FakeFeed();
    const narration = new ReplyNarration();
    const entries = [user('u1', 'Is this safe?'), reply('e0', 'Let me look.'), reply('e1', LONG)];
    expect(narration.next(entries, 'streaming', feed)).toEqual([{ entryId: 'e0', text: 'Let me look.' }]);
    expect(feed.requests).toEqual([]);
    expect(narration.next(entries, 'idle', feed)).toEqual([]);
    expect(feed.requests).toEqual([{ entryId: 'e1', reply: LONG, asked: 'Is this safe?', earlier: 'Let me look.' }]);
    expect(narration.waiting(entries)).toBe(true);
    narration.next(entries, 'idle', feed);
    expect(feed.requests).toHaveLength(1);
  });

  it('takes a reply a tool call closed as final, and asks its rundown at once', () => {
    const feed = new FakeFeed();
    const narration = new ReplyNarration();
    const entries = [user('u1', 'Is this safe?'), reply('e1', LONG)];
    expect(narration.next(entries, 'streaming', feed)).toEqual([]);
    expect(feed.requests).toEqual([]);
    narration.next(entries, 'thinking', feed);
    expect(feed.requests.map(r => r.entryId)).toEqual(['e1']);
  });

  it('says a one-sentence reply naming code before a tool call literally, with no rundown asked', () => {
    const feed = new FakeFeed();
    const narration = new ReplyNarration();
    expect(narration.next([reply('e1', "I'll look at `orders.ts`.")], 'thinking', feed)).toEqual([{ entryId: 'e1', text: "I'll look at orders.ts." }]);
    expect(feed.requests).toEqual([]);
  });

  it('says the rundown sentence by sentence as it streams, each once', () => {
    const feed = new FakeFeed();
    const narration = new ReplyNarration();
    const entries = [reply('e1', LONG)];
    narration.next(entries, 'idle', feed);
    feed.set('e1', 'The orders service skips its lock. One more');
    expect(narration.next(entries, 'idle', feed)).toEqual([{ entryId: 'e1', text: 'The orders service skips its lock.' }]);
    feed.set('e1', 'The orders service skips its lock. One more thing is a flaky test. Want a fix for the lock?', 'done');
    expect(narration.next(entries, 'idle', feed)).toEqual([
      { entryId: 'e1', text: 'One more thing is a flaky test.' }, { entryId: 'e1', text: 'Want a fix for the lock?' },
    ]);
    expect(narration.waiting(entries)).toBe(false);
    expect(narration.next(entries, 'idle', feed)).toEqual([]);
  });

  it('holds a fix card and the closing summary behind a reply whose rundown is coming, and keeps them literal', () => {
    const feed = new FakeFeed();
    const narration = new ReplyNarration();
    const entries: BuddyEntry[] = [reply('e1', LONG), card('p1'), { kind: 'done', id: 'd', at: 't', summary: 'One fix. It is a must.' }];
    expect(narration.next(entries, 'streaming', feed)).toEqual([]);
    expect(feed.requests.map(r => r.entryId)).toEqual(['e1']);
    feed.set('e1', 'The lock is missing.', 'done');
    expect(narration.next(entries, 'idle', feed)).toEqual([
      { entryId: 'e1', text: 'The lock is missing.' },
      { entryId: 'p1', text: 'Proposed a fix: InvoiceService.total still calls priceFor. Log it, or no change?' },
      { entryId: 'd', text: 'One fix.' }, { entryId: 'd', text: 'It is a must.' },
    ]);
  });

  it('reads the reply literally when its rundown fails', () => {
    const feed = new FakeFeed();
    const narration = new ReplyNarration();
    const entries = [reply('e1', 'First. Second. Third.')];
    narration.next(entries, 'idle', feed);
    feed.set('e1', '', 'failed');
    expect(narration.next(entries, 'idle', feed).map(u => u.text)).toEqual(['First.', 'Second.', 'Third.']);
    expect(narration.waiting(entries)).toBe(false);
  });

  it('says the rest of the reply literally when a rundown fails part way, without repeating itself', () => {
    const feed = new FakeFeed();
    const narration = new ReplyNarration();
    const entries = [reply('e1', 'First. Second. Third.'), card('p1')];
    narration.next(entries, 'idle', feed);
    feed.set('e1', 'Three points. And', 'coming');
    expect(narration.next(entries, 'idle', feed).map(u => u.text)).toEqual(['Three points.']);
    feed.set('e1', 'Three points. And', 'failed');
    expect(narration.next(entries, 'idle', feed)).toEqual([
      { entryId: 'e1', text: 'Second.' }, { entryId: 'e1', text: 'Third.' },
      { entryId: 'p1', text: 'Proposed a fix: InvoiceService.total still calls priceFor. Log it, or no change?' },
    ]);
    expect(narration.next(entries, 'idle', feed)).toEqual([]);
  });

  it('hush forgets a rundown that was waiting', () => {
    const feed = new FakeFeed();
    const narration = new ReplyNarration();
    const entries = [reply('e1', LONG)];
    narration.next(entries, 'idle', feed);
    narration.hush(entries);
    expect(narration.waiting(entries)).toBe(false);
    feed.set('e1', 'Late.', 'done');
    expect(narration.next(entries, 'idle', feed)).toEqual([]);
  });
});

describe('spoken answers', () => {
  it('recognises the short phrases only', () => {
    for (const text of ['Log it.', 'yes, log it', 'Okay log it please', 'log', 'Log the fix']) {
      expect(voiceDecision(text)).toBe('log');
    }
    for (const text of ['No change.', 'no changes', 'Skip it', 'leave it']) {
      expect(voiceDecision(text)).toBe('decline');
    }
    for (const text of ['Why would I log it?', 'no', 'change the log level', 'yes']) {
      expect(voiceDecision(text)).toBeNull();
    }
  });

  it('finds the newest pending card', () => {
    expect(pendingProposal([card('a'), card('b'), card('c', 'logged')])?.id).toBe('b');
    expect(pendingProposal([reply('e', 'x')])).toBeUndefined();
  });
});
