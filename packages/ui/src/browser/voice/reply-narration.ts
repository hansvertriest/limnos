/**
 * @mechanic reply-narration
 * @responsibility Decide what of the Review Buddy's conversation still has to be said aloud, so each sentence is said exactly once, and recognise a spoken answer to a fix card.
 * @hides How far each buddy reply has been said (an offset into its markdown), sentence splitting (while a reply streams only complete sentences go out; code blocks are skipped), turning markdown into speakable text, announcing a fix card once ("Proposed a fix: …. Log it, or no change?") and the review's closing summary, skipping what was there before voice started, and the phrases that count as "log it" and "no change".
 * @interface `skip(entries)` marks what is there as said; `next(entries, status)` returns the new utterances (entry id + text) in conversation order; `hush(entries)` drops the rest of what is there; `speakable(md)`, `segments(text, final)`, `voiceDecision(text)` and `pendingProposal(entries)`.
 * @dependsOn ui-api-contract
 * @rejected Narrating raw SSE frames: the buddy store already folds them into entries, and offsets into an entry's text survive a reconnect's snapshot.
 * @invariant a sentence is released at most once per entry
 */
import type { BuddyEntry, BuddyStatus } from '../../contract/ui-api-contract';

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

/** Narration of one review subject's conversation (a PR's or a step's): what each entry has had said. */
export class ReplyNarration {
  /** How far each buddy entry was said; Infinity when it is done with. */
  private readonly said = new Map<string, number>();
  /** Cards and closing summaries already said (or skipped). */
  private readonly announced = new Set<string>();

  /** Voice started: what is there already is history, not read. */
  public skip(entries: readonly BuddyEntry[]): void {
    for (const entry of entries) {
      this.said.set(entry.id, Number.POSITIVE_INFINITY);
      this.announced.add(entry.id);
    }
  }

  /** Stop: what is there now goes unsaid, including the rest of a reply still streaming. */
  public hush(entries: readonly BuddyEntry[]): void {
    this.skip(entries);
  }

  /** What is new to say, in conversation order. A reply is final once a later entry exists or the turn is over. */
  public next(entries: readonly BuddyEntry[], status: BuddyStatus): Utterance[] {
    const out: Utterance[] = [];
    const turnRuns = status === 'thinking' || status === 'streaming';
    entries.forEach((entry, index) => {
      switch (entry.kind) {
        case 'buddy': {
          const from = this.said.get(entry.id) ?? 0;
          if (from === Number.POSITIVE_INFINITY) {
            return;
          }
          const final = index < entries.length - 1 || !turnRuns;
          const fresh = segments(entry.text, final).filter(segment => segment.end > from);
          out.push(...fresh.filter(segment => segment.speech !== '').map(segment => ({ entryId: entry.id, text: segment.speech })));
          this.said.set(entry.id, final ? Number.POSITIVE_INFINITY : fresh.at(-1)?.end ?? from);
          return;
        }
        case 'proposal':
          if (!this.announced.has(entry.id)) {
            this.announced.add(entry.id);
            if (entry.state === 'pending') {
              out.push({ entryId: entry.id, text: announcement(entry) });
            }
          }
          return;
        case 'done':
          if (!this.announced.has(entry.id)) {
            this.announced.add(entry.id);
            out.push(...segments(entry.summary, true).filter(segment => segment.speech !== '').map(segment => ({ entryId: entry.id, text: segment.speech })));
          }
          return;
        default:
          return;
      }
    });
    return out;
  }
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
