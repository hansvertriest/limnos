/**
 * @mechanic reply-narration
 * @responsibility Decide what of the Review Buddy's conversation still has to be said aloud, so each reply is said once, as its spoken rundown or literally when it is already short and plain, and recognise a spoken answer to a fix card.
 * @hides How far each buddy reply has been said; which replies are said literally (at most two short sentences with no list, table, heading, quote or code, or one sentence whose only markup is code spans: no rundown is asked) and which as a rundown (asked from rundown-feed once the reply is final, that is closed by a tool call (the status leaves `streaming`) or the end of the turn, with the user's message and what was said before in the turn); sentence splitting of the literal text and of the rundown as it streams (only complete sentences go out); falling back to the literal sentences when a rundown failed (before any of it was said: all of them; part way: from about as far as it got, one written sentence per spoken one, none said twice); holding back later utterances while an earlier reply's rundown is still coming, so the conversation order holds; without a feed (no rundown offered) reading a reply literally sentence by sentence while it streams; turning markdown into speakable text; announcing a fix card once ("Proposed a fix: …. Log it, or no change?") and the review's closing summary; skipping what was there before voice started; and the phrases that count as "log it" and "no change".
 * @interface `skip(entries)` marks what is there as said; `next(entries, status, feed?)` returns the new utterances (entry id + text) in conversation order and asks the feed for the rundowns it needs; `waiting(entries)` → whether a reply is waiting for its rundown; `hush(entries)` drops the rest of what is there; `speakable(md)`, `segments(text, final)`, `plainReply(md)`, `voiceDecision(text)` and `pendingProposal(entries)`.
 * @dependsOn ui-api-contract, rundown-feed
 * @rejected Narrating raw SSE frames: the buddy store already folds them into entries, and offsets into an entry's text survive a reconnect's snapshot. Rejected too: Reading a reply sentence by sentence while it streams when a rundown is offered: it reads lists, paths and code aloud and can't give the gist; the rundown waits for the reply (or the part a tool call closed) and costs about a second before the first sentence.
 * @invariant a sentence is released at most once per entry
 * @invariant fix cards, the closing summary and literal replies are never rewritten (r16); a failed rundown falls back to the literal reply (r17)
 */
import type { BuddyEntry, BuddyStatus } from '../../contract/ui-api-contract';
import type { RundownSource } from './rundown-feed';

/** One thing to say, and the entry it belongs to (so the overlay can highlight it). */
export interface Utterance {
  readonly entryId: string;
  readonly text: string;
}

/** One piece of a reply: where it ends in the markdown, and how it sounds ('' for nothing to say). */
interface Segment {
  readonly end: number;
  readonly speech: string;
}

const FENCE = /^\s*(```|~~~)/;
/** A sentence ends at its punctuation, with closing quotes, brackets or emphasis, once whitespace follows. */
const SENTENCE_END = /[.!?…]+["'”’)\]*_`]*(?=\s)/g;
/** A numbered list marker such as `1.`: not the end of a sentence. */
const LIST_NUMBER = /^\s*\d+$/;
const TABLE_SEPARATOR = /^\s*\|?[\s:|-]+\|?\s*$/;

/** Inline markdown in prose (not code) made plain. */
function plainProse(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<https?:[^>]+>/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/(\*\*|~~)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?=\S)(.+?)\*(?!\w)/g, '$1$2')
    .replace(/(^|\W)__?(?=\S)(.+?)__?(?!\w)/g, '$1$2')
    .replace(/\*+/g, '');
}

/** One line (or part of one) of markdown as it should sound: no markers, links as their text, code as its words. */
export function speakable(markdown: string): string {
  let line = markdown;
  if (/^\s*\|/.test(line)) {
    if (TABLE_SEPARATOR.test(line)) {
      return '';
    }
    line = line.split('|').map(cell => cell.trim()).filter(Boolean).join(', ');
  }
  line = line
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*(>\s?)+/, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\s*\[[ xX]\]\s+/, '');
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
    return '';
  }
  const spoken = line
    .split(/(`[^`]*`)/)
    .map(part => part.startsWith('`') && part.endsWith('`') && part.length > 1 ? part.slice(1, -1) : plainProse(part))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : '';
}

/**
 * The complete pieces of `text`. While `final` is false the text still grows, so an unfinished line
 * gives only the sentences whitespace already closed, and a code block nothing until it closes. A
 * piece's end never moves as text is added, so an offset into it stays valid.
 */
export function segments(text: string, final: boolean): Segment[] {
  const out: Segment[] = [];
  let pos = 0;
  let inFence = false;
  while (pos < text.length) {
    const newline = text.indexOf('\n', pos);
    const lineEnd = newline < 0 ? text.length : newline;
    const complete = newline >= 0 || final;
    const next = newline < 0 ? text.length : newline + 1;
    const line = text.slice(pos, lineEnd);
    if (FENCE.test(line) || inFence) {
      if (!complete) {
        break;
      }
      if (FENCE.test(line)) {
        inFence = !inFence;
      }
      out.push({ end: next, speech: '' });
      pos = next;
      continue;
    }
    let cut = 0;
    for (const match of line.matchAll(SENTENCE_END)) {
      const end = match.index + match[0].length;
      if (LIST_NUMBER.test(line.slice(cut, end).replace(/[.)]+$/, ''))) {
        continue;
      }
      out.push({ end: pos + end, speech: speakable(line.slice(cut, end)) });
      cut = end;
    }
    if (!complete) {
      break;
    }
    out.push({ end: next, speech: speakable(line.slice(cut)) });
    pos = next;
  }
  return out;
}

/** What a fix card says aloud. */
export function announcement(entry: BuddyEntry & { kind: 'proposal' }): string {
  const problem = speakable(entry.draft.problem).replace(/[.!?…]+$/, '');
  return `Proposed a fix: ${problem}. Log it, or no change?`;
}

/** Markdown that is no plain prose: a list, table, heading, quote or code block. */
const NOT_PLAIN = /^\s*(?:```|~~~|[-*+]\s|\d+[.)]\s|\||#{1,6}\s|>)/m;
const CODE_SPAN = /`/;
/** Longer than this is no short reply, however few its sentences. */
const PLAIN_CHARS = 280;

/**
 * A reply short and plain enough to say as it is: at most two sentences, nothing a rundown would put
 * in words. One sentence may name code ("I'll look at `orders.ts`." before a tool call): its code is
 * said as its words, which costs less than a model call per tool call.
 */
export function plainReply(markdown: string): boolean {
  if (markdown.trim().length > PLAIN_CHARS || NOT_PLAIN.test(markdown)) {
    return false;
  }
  const sentences = segments(markdown, true).filter(segment => segment.speech !== '').length;
  return sentences <= (CODE_SPAN.test(markdown) ? 1 : 2);
}

/** Narration of one review subject's conversation (a PR's or a step's): what each entry has had said. */
export class ReplyNarration {
  /** How far each buddy entry was said (into its markdown); Infinity when it is done with. */
  private readonly said = new Map<string, number>();
  /** How far each reply's rundown was said (into the rundown's text). */
  private readonly rundownSaid = new Map<string, number>();
  /** What was said aloud per entry, for the next rundown's `earlier`. */
  private readonly spoken = new Map<string, string[]>();
  /** Cards and closing summaries already said (or skipped). */
  private readonly announced = new Set<string>();
  /** Replies whose rundown is on its way: nothing after them is said yet. */
  private readonly pending = new Set<string>();

  /** Voice started: what is there already is history, not read. */
  public skip(entries: readonly BuddyEntry[]): void {
    for (const entry of entries) {
      this.said.set(entry.id, Number.POSITIVE_INFINITY);
      this.announced.add(entry.id);
    }
    this.pending.clear();
  }

  /** Stop: what is there now goes unsaid, including the rest of a reply still streaming or waiting for its rundown. */
  public hush(entries: readonly BuddyEntry[]): void {
    this.skip(entries);
  }

  /** Whether a reply among `entries` waits for its rundown (as of the last `next`). */
  public waiting(entries: readonly BuddyEntry[]): boolean {
    return entries.some(entry => this.pending.has(entry.id));
  }

  /**
   * What is new to say, in conversation order. A reply is final once a later entry exists or the buddy
   * no longer streams it (a tool call closed it, or the turn is over). With a `feed` (rundowns offered) a reply that isn't short and plain is said as its rundown
   * once final, and what follows waits for it; without one, replies are read literally as they stream.
   */
  public next(entries: readonly BuddyEntry[], status: BuddyStatus, feed?: RundownSource): Utterance[] {
    const out: Utterance[] = [];
    // The server closes a reply's draft before it says `thinking` (a tool call): only `streaming` still grows the last reply.
    const grows = status === 'streaming';
    const say = (entryId: string, texts: readonly string[]): void => {
      if (texts.length > 0) {
        out.push(...texts.map(text => ({ entryId, text })));
        this.spoken.set(entryId, [...this.spoken.get(entryId) ?? [], ...texts]);
      }
    };
    for (const [index, entry] of entries.entries()) {
      switch (entry.kind) {
        case 'buddy': {
          const from = this.said.get(entry.id) ?? 0;
          if (from === Number.POSITIVE_INFINITY) {
            continue;
          }
          const final = index < entries.length - 1 || !grows;
          if (feed === undefined || (final && plainReply(entry.text))) {
            const fresh = segments(entry.text, final).filter(segment => segment.end > from);
            say(entry.id, speeches(fresh));
            this.said.set(entry.id, final ? Number.POSITIVE_INFINITY : fresh.at(-1)?.end ?? from);
            this.pending.delete(entry.id);
            continue;
          }
          if (!final) {
            // It may still turn out short, and a rundown needs the whole reply: wait.
            return out;
          }
          const progress = feed.progress(entry.id);
          if (progress === undefined) {
            feed.request(entry.id, entry.text, this.asked(entries, index), this.earlier(entries, index));
            this.pending.add(entry.id);
            return out;
          }
          const saidOfRundown = this.rundownSaid.get(entry.id) ?? 0;
          if (progress.state === 'failed') {
            // Nothing of it said yet: the reply as written. Some said: the reply as written from about as far
            // as the rundown got (one written sentence per spoken one), leaving out what was already said.
            const literal = speeches(segments(entry.text, true).filter(segment => segment.end > from));
            const saidAloud = new Set(this.spoken.get(entry.id) ?? []);
            say(entry.id, literal.slice(saidAloud.size).filter(text => !saidAloud.has(text)));
            this.said.set(entry.id, Number.POSITIVE_INFINITY);
            this.pending.delete(entry.id);
            continue;
          }
          const done = progress.state === 'done';
          const fresh = segments(progress.text, done).filter(segment => segment.end > saidOfRundown);
          say(entry.id, speeches(fresh));
          this.rundownSaid.set(entry.id, fresh.at(-1)?.end ?? saidOfRundown);
          if (!done) {
            this.pending.add(entry.id);
            return out;
          }
          this.said.set(entry.id, Number.POSITIVE_INFINITY);
          this.pending.delete(entry.id);
          continue;
        }
        case 'proposal':
          if (!this.announced.has(entry.id)) {
            this.announced.add(entry.id);
            if (entry.state === 'pending') {
              say(entry.id, [announcement(entry)]);
            }
          }
          continue;
        case 'done':
          if (!this.announced.has(entry.id)) {
            this.announced.add(entry.id);
            say(entry.id, speeches(segments(entry.summary, true)));
          }
          continue;
        default:
          continue;
      }
    }
    return out;
  }

  /** The user's message the reply at `index` answers: the last one before it. */
  private asked(entries: readonly BuddyEntry[], index: number): string | undefined {
    for (let i = index - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry?.kind === 'user') {
        return entry.text;
      }
    }
    return undefined;
  }

  /** What was said aloud in this turn before the reply at `index`: since the user's last message. */
  private earlier(entries: readonly BuddyEntry[], index: number): string | undefined {
    const texts: string[] = [];
    for (let i = index - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry === undefined || entry.kind === 'user') {
        break;
      }
      texts.unshift(...this.spoken.get(entry.id) ?? []);
    }
    return texts.length > 0 ? texts.join(' ') : undefined;
  }
}

function speeches(pieces: readonly Segment[]): string[] {
  return pieces.map(segment => segment.speech).filter(speech => speech !== '');
}

/** The newest fix card still waiting for Log fix / No change. */
export function pendingProposal(entries: readonly BuddyEntry[]): (BuddyEntry & { kind: 'proposal' }) | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.kind === 'proposal' && entry.state === 'pending') {
      return entry;
    }
  }
  return undefined;
}

const LOG = /^(?:(?:yes|yeah|yep|ok|okay|sure)\s+)?(?:please\s+)?(?:log\s+(?:it|that|this|the\s+fix)|log\s+fix|log)(?:\s+please)?$/;
const DECLINE = /^(?:no\s+change|no\s+changes|no\s+thanks|skip(?:\s+it)?|leave\s+it|decline)$/;

/**
 * A spoken answer to a fix card: only the short phrases ("log it", "yes, log it", "no change",
 * "skip it"), so a question that happens to contain "log" is sent as a message.
 */
export function voiceDecision(text: string): 'log' | 'decline' | null {
  const said = text.toLowerCase().replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (LOG.test(said)) {
    return 'log';
  }
  return DECLINE.test(said) ? 'decline' : null;
}
