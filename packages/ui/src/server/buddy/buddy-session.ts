/** @mechanic review-buddy */
import type { BuddyContext, BuddyEntry, BuddyFrame, BuddyStatus, BuddyView, FixDraft, FixPatch, OutputReview, ReviewBase, ReviewFix } from '../../contract/ui-api-contract.js';
import type { BuddyLogStore, SavedBuddyLog } from './buddy-log-store.js';
import { FixList, FixRejected, where } from './fix-list.js';
import type { FixStepLocator } from './fix-list.js';
import type { BuddyComments, SubjectName } from './subject-sources.js';

export type BuddyListener = (frame: BuddyFrame) => void;

/**
 * One review subject's buddy (a PR's or a step's): its conversation, fix list and live state, and who listens (Observer). Every
 * change is saved and sent to the listeners as a frame; the reply streaming in is a draft entry
 * until a tool call or the end of the turn closes it.
 */
export class BuddySession {
  private entries: BuddyEntry[];
  private list: FixList;
  private doneAt: string | undefined;
  private draft: { readonly id: string; text: string } | undefined;
  private statusValue: BuddyStatus = 'idle';
  private errorValue: string | undefined;
  private readonly listeners = new Set<BuddyListener>();
  /** What the agent should hear with the next message: decisions made in the UI since its last turn. */
  private notes: string[] = [];
  private nextEntry: number;
  private nextProposal: number;
  private saving: Promise<void> = Promise.resolve();
  public sessionId: string | undefined;
  /** The user's dyffle comments as the agent last read them; a turn sends them again once they differ. Not saved: after a restart the next turn sends them again. */
  public sentComments: string | undefined;
  /** The review base the agent's prompts last described (a PR's); a turn on another base says it switched. Not saved: after a restart the next turn describes the base again. */
  public describedBase: ReviewBase | undefined;
  /** The review base the user last showed this PR against; a request without one (a fix card, a fix edit) reads the PR against it. */
  public shownBase: ReviewBase | undefined;
  private commentCount = 0;
  /** A step's output review as last streamed, so a change of it (a viewed mark, an edit) streams once. */
  private streamedReview: string | undefined;
  /** The running turn's abort, while one runs. */
  public turn: AbortController | undefined;

  /** `key`: the subject key, what its log is stored under; `name`: how its source names the subject now. */
  constructor(
    public readonly runId: string,
    public readonly key: string,
    private name: SubjectName,
    saved: SavedBuddyLog,
    private readonly store: BuddyLogStore,
    private readonly clock: () => Date,
  ) {
    this.entries = [...saved.conversation.entries];
    this.sessionId = saved.conversation.sessionId;
    this.list = new FixList({ pr: name.pr, repo: name.repo }, saved.fixes.fixes, Math.max(saved.fixes.nextFix, 1));
    this.doneAt = saved.fixes.done ? saved.fixes.doneAt ?? '' : undefined;
    this.nextEntry = nextNumber(this.entries.filter(e => e.kind !== 'proposal').map(e => e.id), 'e');
    this.nextProposal = nextNumber(this.entries.filter(e => e.kind === 'proposal').map(e => e.id), 'p');
  }

  /** The PR's id now ('' for a step). */
  public get pr(): string {
    return this.name.pr;
  }

  public get repo(): string {
    return this.name.repo;
  }

  public get title(): string {
    return this.name.title;
  }

  /** Follows the PR's name: a repo's first PR is `<repo>` until its slice branch exists, then `<repo>:<n>`. Its fixes are stamped with the new id. */
  public rename(name: SubjectName): void {
    if (name.pr === this.name.pr && name.repo === this.name.repo && name.title === this.name.title) {
      return;
    }
    this.name = name;
    this.list = new FixList({ pr: name.pr, repo: name.repo }, this.list.fixes, this.list.next);
    this.saveFixes();
  }

  public get busy(): boolean {
    return this.turn !== undefined;
  }

  public get done(): boolean {
    return this.doneAt !== undefined;
  }

  public get fixes(): readonly ReviewFix[] {
    return this.list.fixes;
  }

  public get history(): readonly BuddyEntry[] {
    return this.entries;
  }

  public get hasStarted(): boolean {
    return this.entries.length > 0;
  }

  public view(): BuddyView {
    const draft = this.draft;
    return {
      runId: this.runId,
      subject: this.name.subject,
      pr: this.name.pr,
      repo: this.name.repo,
      title: this.name.title,
      status: this.statusValue,
      ...this.errorValue !== undefined ? { error: this.errorValue } : {},
      entries: draft !== undefined ? [...this.entries, { kind: 'buddy', id: draft.id, at: this.now(), text: draft.text }] : [...this.entries],
      fixes: this.list.fixes,
      done: this.done,
      comments: this.commentCount,
    };
  }

  /** How many line comments the user has on this subject now; listeners hear when it changed. */
  /** The subject's comments now: a `comments` frame when the count (or a step's output review) changed. */
  public setComments(comments: Pick<BuddyComments, 'count' | 'review'>): void {
    const review = comments.review === undefined ? undefined : JSON.stringify(comments.review);
    if (comments.count === this.commentCount && review === this.streamedReview) {
      return;
    }
    this.commentCount = comments.count;
    this.streamedReview = review;
    this.emit(comments.review === undefined ? { type: 'comments', count: comments.count } : { type: 'comments', count: comments.count, review: comments.review satisfies OutputReview });
  }

  public subscribe(listener: BuddyListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public setStatus(status: BuddyStatus, error?: string): void {
    this.statusValue = status;
    this.errorValue = error;
    this.emit({ type: 'status', status, ...error !== undefined ? { error } : {} });
  }

  /** Takes the notes for the next prompt; give them back with {@link restoreNotes} when the turn fails. */
  public takeNotes(): string[] {
    return this.notes.splice(0);
  }

  public restoreNotes(notes: readonly string[]): void {
    this.notes.unshift(...notes);
  }

  public addUser(text: string, context: BuddyContext | undefined, voice = false): BuddyEntry {
    const entry: BuddyEntry = { kind: 'user', id: this.entryId(), at: this.now(), text, ...context !== undefined ? { context } : {}, ...voice ? { voice: true } : {} };
    this.push(entry);
    if (this.done) {
      this.doneAt = undefined;
      this.saveFixes();
    }
    return entry;
  }

  public appendText(delta: string): void {
    if (this.draft === undefined) {
      this.draft = { id: this.entryId(), text: '' };
      this.setStatus('streaming');
    }
    this.draft.text += delta;
    this.emit({ type: 'delta', entryId: this.draft.id, text: delta });
  }

  /** Closes the reply streaming in, if any, as a finished entry. */
  public closeDraft(): void {
    const draft = this.draft;
    if (draft === undefined) {
      return;
    }
    this.draft = undefined;
    const text = draft.text.trim();
    if (text !== '') {
      this.push({ kind: 'buddy', id: draft.id, at: this.now(), text });
    }
  }

  /** The draft as the list would store it, or FixRejected (incomplete, or a twin of a logged fix). */
  public checkDraft(draft: FixDraft): FixDraft {
    return this.list.check(draft);
  }

  /** Log fix was refused for a pending card (a pipeline fix that doesn't apply or breaks the pipeline): the card shows why, and the agent hears it. */
  public refuseProposal(id: string, reason: string): void {
    const proposal = this.proposal(id);
    if (proposal === undefined) {
      return;
    }
    this.replace({ ...proposal, error: reason });
    this.notes.push(`The user pressed Log fix on ${id}, but it was refused: ${reason}. Propose a corrected one if it is still worth doing.`);
  }

  /** Shows a fix card; a draft the list would refuse (a twin of a logged fix) never becomes one, so Log fix can't fail. */
  public propose(draft: FixDraft): string {
    this.list.check(draft);
    this.closeDraft();
    const id = `p${this.nextProposal++}`;
    this.push({ kind: 'proposal', id, at: this.now(), draft, state: 'pending' });
    return id;
  }

  public proposal(id: string): (BuddyEntry & { kind: 'proposal' }) | undefined {
    const entry = this.entries.find(e => e.id === id);
    return entry?.kind === 'proposal' ? entry : undefined;
  }

  /** Logs a pending proposal as a fix; a logged one answers the fix it became. `by`: the user's Log fix button, or the agent after the user agreed in words. */
  public logProposal(id: string, locator: FixStepLocator, by: 'user' | 'buddy'): ReviewFix {
    const proposal = this.proposal(id);
    if (proposal === undefined) {
      throw new FixRejected(`no proposal ${id}`);
    }
    // Idempotent: logging a logged card again (a double click, the agent after the user) answers its fix.
    const logged = proposal.state === 'logged' ? this.list.find(proposal.fixId ?? '') : undefined;
    if (logged !== undefined) {
      return logged;
    }
    if (proposal.state !== 'pending') {
      throw new FixRejected(`proposal ${id} is already ${proposal.state}`);
    }
    const fix = this.addFix(proposal.draft, locator);
    const { error: _error, ...card } = proposal;
    this.replace({ ...card, state: 'logged', fixId: fix.id });
    if (by === 'user') {
      this.notes.push(`The user pressed Log fix on ${id}: it is fix #${this.list.numberOf(fix.id)}.`);
    }
    return fix;
  }

  public declineProposal(id: string): void {
    const proposal = this.proposal(id);
    if (proposal === undefined) {
      throw new FixRejected(`no proposal ${id}`);
    }
    if (proposal.state !== 'pending') {
      throw new FixRejected(`proposal ${id} is already ${proposal.state}`);
    }
    this.replace({ ...proposal, state: 'declined' });
    this.notes.push(`The user pressed No change on ${id}: leave it be.`);
  }

  /** A fix the agent logs without a card, after the user agreed in words. */
  public logDraft(draft: FixDraft, locator: FixStepLocator): ReviewFix {
    this.closeDraft();
    const fix = this.addFix(draft, locator);
    this.push({ kind: 'note', id: this.entryId(), at: this.now(), text: `Logged fix #${this.list.numberOf(fix.id)}: ${where(fix)}` });
    return fix;
  }

  public updateFix(id: string, patch: FixPatch, locator: FixStepLocator): ReviewFix {
    const { list, fix } = this.list.update(id, patch, locator, this.now());
    this.list = list;
    this.notes.push(`The user edited fix #${list.numberOf(id)}; it now reads: [${fix.priority}] ${where(fix)}: ${fix.problem} → ${fix.fix}`);
    this.fixesChanged();
    return fix;
  }

  public removeFix(id: string): void {
    const fix = this.list.find(id);
    const number = this.list.numberOf(id);
    this.list = this.list.remove(id);
    if (fix !== undefined) {
      this.notes.push(`The user removed fix #${number} (${fix.problem}); the fixes after it moved up one.`);
    }
    this.fixesChanged();
  }

  /**
   * Ends the review: pending proposals are declined, and the done entry closes the conversation. A
   * review finished again (after a new message reopened it) keeps one done entry: the earlier ones
   * become a one-line note, so the fix list is shown once. `by`: the Finish review button or the
   * agent's finish_review tool.
   */
  public finish(summary: string, by: 'user' | 'buddy'): void {
    this.closeDraft();
    for (const entry of this.entries) {
      if (entry.kind === 'proposal' && entry.state === 'pending') {
        this.replace({ ...entry, state: 'declined' });
      } else if (entry.kind === 'done') {
        this.replace({ kind: 'note', id: entry.id, at: entry.at, text: `Finished the review earlier: ${entry.summary}` });
      }
    }
    if (by === 'user') {
      this.notes.push(`The user pressed Finish review: the review is finished with ${this.list.fixes.length} fix(es); pending proposals were declined.`);
    }
    this.doneAt = this.now();
    this.push({ kind: 'done', id: this.entryId(), at: this.doneAt, summary: summary.trim() });
    this.fixesChanged();
  }

  /** Saves the conversation (the fixes are saved as they change). */
  public saveConversation(): Promise<void> {
    const conversation = { ...this.sessionId !== undefined ? { sessionId: this.sessionId } : {}, entries: [...this.entries] };
    return this.enqueue(() => this.store.saveConversation(this.runId, this.key, conversation));
  }

  /** Waits for every save so far. */
  public flushed(): Promise<void> {
    return this.saving;
  }

  private addFix(draft: FixDraft, locator: FixStepLocator): ReviewFix {
    const { list, fix } = this.list.add(draft, locator, this.now());
    this.list = list;
    this.fixesChanged();
    return fix;
  }

  private fixesChanged(): void {
    this.saveFixes();
    this.emit({ type: 'fixes', fixes: this.list.fixes, done: this.done });
  }

  private saveFixes(): void {
    const fixes = { fixes: this.list.fixes, done: this.done, ...this.doneAt !== undefined ? { doneAt: this.doneAt } : {}, nextFix: this.list.next };
    const owner = { pr: this.name.pr, repo: this.name.repo, title: this.name.title };
    void this.enqueue(() => this.store.saveFixes(this.runId, this.key, fixes, owner));
  }

  private push(entry: BuddyEntry): void {
    this.entries.push(entry);
    this.emit({ type: 'entry', entry });
    void this.saveConversation();
  }

  private replace(entry: BuddyEntry): void {
    this.entries = this.entries.map(e => e.id === entry.id ? entry : e);
    this.emit({ type: 'entry', entry });
    void this.saveConversation();
  }

  private emit(frame: BuddyFrame): void {
    for (const listener of [...this.listeners]) {
      listener(frame);
    }
  }

  /** Saves run one after another, so an older write never lands after a newer one. A failed save only loses that save. */
  private enqueue(save: () => Promise<void>): Promise<void> {
    this.saving = this.saving.then(save).catch((error: unknown) => {
      console.error(`limnos: could not save the review buddy of ${this.runId}/${this.key}: ${error instanceof Error ? error.message : String(error)}`);
    });
    return this.saving;
  }

  private entryId(): string {
    return `e${this.nextEntry++}`;
  }

  private now(): string {
    return this.clock().toISOString();
  }
}

function nextNumber(ids: readonly string[], prefix: string): number {
  return ids.reduce((highest, id) => id.startsWith(prefix) ? Math.max(highest, Number(id.slice(prefix.length)) || 0) : highest, 0) + 1;
}
