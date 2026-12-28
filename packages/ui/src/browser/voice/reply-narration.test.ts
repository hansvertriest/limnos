import { describe, expect, it } from 'vitest';
import type { BuddyEntry } from '../../contract/ui-api-contract';
import { announcement, pendingProposal, ReplyNarration, segments, speakable, voiceDecision } from './reply-narration';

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
