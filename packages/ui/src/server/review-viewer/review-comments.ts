/**
 * @mechanic review-comments
 * @responsibility Keep the user's dyffle review of each PR (line comments, the overall comment and the viewed files), as dyffle's pages save it, and give it to the Review Buddy as text.
 * @hides The `<project>/.limnos/reviews/<run-id>/<pr-key>/dyffle/live.json` layout (the PR's stable key, see pr-review) (dyffle's ReviewStore, one review per PR under the key `live`), checking what a page sends with dyffle's own reader, stamping the PR's head and title, stamping each comment on a removed line (`side: LEFT`, whose line number is the base's) with the base commit it was made against (`baseCommit`), so under another base it reads as outside the diff and a page saving it back can't move it (only its text changes), telling listeners which page saved, and the wording of the comments for the buddy. Head-side comments are the same under every base.
 * @interface `pr` is the PR's key; `base` the commit the PR is shown against. read(run, pr, base?) → the review JSON (an empty one when there is none), removed-line comments made against another base marked `outsideDiff`; save(run, pr, json, facts (title, head, base), client?) → the stored review; comments(run, pr) → the review as stored; promptText(run, pr, base?) → the comments as text for the buddy ('' for none); subscribe(listener) → stop.
 * @dependsOn buddy-log-store
 * @rejected The browser keeping comments (dyffle's default under `serve`): the buddy reads them on the server, and every device sees the same review.
 */
import { join } from 'node:path';
import { readReviewInput, ReviewStore } from 'dyffle';
import type { Review, ReviewComment } from 'dyffle';
import { prReviewFolder } from '../buddy/buddy-log-store.js';

/** The one review a PR has: dyffle's key for a branch's whole change. */
export const PR_REVIEW_KEY = 'live';

/** What a saved review is stamped with: the PR's title and head, and the base its page shows. */
export interface ReviewFacts {
  readonly title: string;
  readonly headCommit: string;
  readonly baseCommit: string;
}

/** A stored line comment: a removed-line one carries the base commit it was made against. */
type BasedComment = ReviewComment & { readonly baseCommit?: string };

/** A removed-line comment made against another base than `base`: its line number is that base's. */
function madeElsewhere(comment: BasedComment, base: string | undefined): boolean {
  return comment.side === 'LEFT' && base !== undefined && comment.baseCommit !== undefined && comment.baseCommit !== base;
}

/** A saved review: which PR, which page saved it (so that page skips its own echo), how many comments. */
export type ReviewSavedListener = (event: { readonly runId: string; readonly pr: string; readonly key: string; readonly client: string | null; readonly comments: number }) => void;

/** dyffle reviews of PRs, kept next to the buddy's log of each PR. */
export class ReviewComments {
  private readonly listeners = new Set<ReviewSavedListener>();

  /** `dir`: the reviews folder (`<project>/.limnos/reviews`). */
  constructor(private readonly dir: string) {}

  public comments(runId: string, pr: string): Review {
    return this.store(runId, pr).read(PR_REVIEW_KEY) ?? { key: PR_REVIEW_KEY, updatedAt: '', body: '', comments: [], viewed: {} };
  }

  /** The review as a page under `base` reads it: a removed-line comment made against another base is outside its diff. */
  public read(runId: string, pr: string, base?: string): string {
    const { key, body, comments, viewed, ...rest } = this.comments(runId, pr);
    const shown = comments.map(comment => (madeElsewhere(comment, base) ? { ...comment, outsideDiff: true } : comment));
    return JSON.stringify({ key, body, comments: shown, viewed, ...rest.headCommit !== undefined ? { headCommit: rest.headCommit } : {} });
  }

  /**
   * Stores what a page sent; throws on a review dyffle's reader refuses. A new removed-line comment
   * is stamped with the page's base; one made against another base keeps everything but its text,
   * so the `outsideDiff` it was shown with never sticks.
   */
  public save(runId: string, pr: string, json: string, facts: ReviewFacts, client?: string): Review {
    const input = readReviewInput(JSON.parse(json) as unknown);
    const stored = new Map<string, BasedComment>(this.comments(runId, pr).comments.map(comment => [comment.id, comment]));
    const comments = input.comments.map((comment: BasedComment): BasedComment => {
      if (comment.side !== 'LEFT') {
        return comment;
      }
      const before = stored.get(comment.id);
      if (before !== undefined && madeElsewhere(before, facts.baseCommit)) {
        return { ...before, body: comment.body };
      }
      return { ...comment, baseCommit: before?.baseCommit ?? comment.baseCommit ?? facts.baseCommit };
    });
    const review: Review = { key: PR_REVIEW_KEY, title: facts.title, headCommit: facts.headCommit, updatedAt: new Date().toISOString(), ...input, comments };
    this.store(runId, pr).write(review);
    for (const listener of this.listeners) {
      try {
        listener({ runId, pr, key: PR_REVIEW_KEY, client: client ?? null, comments: review.comments.length });
      } catch {
        // A failing listener must not stop the others, nor the save.
      }
    }
    return review;
  }

  public subscribe(listener: ReviewSavedListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The PR's comments as the buddy reads them: the overall comment, then each line comment with
   * its id, file, line, side, symbol and the code it was made on; a removed-line comment made
   * against another base than `base` says so (its line number is that base's). '' when there are none.
   */
  public promptText(runId: string, pr: string, base?: string): string {
    const review = this.comments(runId, pr);
    const overall = review.body.trim();
    if (review.comments.length === 0 && overall === '') {
      return '';
    }
    const lines = [`The user's review comments in the diff view (${review.comments.length} line comment${review.comments.length === 1 ? '' : 's'}):`];
    if (overall !== '') {
      lines.push(`- Overall: ${overall}`);
    }
    for (const comment of [...review.comments].sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1))) {
      const side = comment.side === 'LEFT' ? 'removed line' : 'line';
      const symbol = comment.symbol !== undefined && comment.symbol !== null && comment.symbol !== '' ? ` in \`${comment.symbol}\`` : '';
      const code = comment.code !== undefined && comment.code.trim() !== '' ? ` on \`${comment.code.trim()}\`` : '';
      const elsewhere = madeElsewhere(comment, base) ? ` (outside the diff: made against another base, ${(comment as BasedComment).baseCommit?.slice(0, 7) ?? ''}, whose line numbers differ)` : '';
      const outside = elsewhere !== '' ? elsewhere : comment.outsideDiff === true ? ' (outside the diff)' : '';
      lines.push(`- [${comment.id}] ${comment.path} ${side} ${comment.line}${symbol}${code}${outside}: ${comment.body.trim()}`);
    }
    return lines.join('\n');
  }

  private store(runId: string, pr: string): ReviewStore {
    return new ReviewStore(join(prReviewFolder(this.dir, runId, pr), 'dyffle'));
  }
}
