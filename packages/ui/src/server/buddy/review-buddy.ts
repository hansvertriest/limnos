/**
 * @mechanic review-buddy
 * @responsibility Run the Review Buddy of one PR (run + repo): its conversation and agreed fix list, one agent turn at a time, with every change streamed to whoever listens.
 * @hides A Facade over buddy sessions, the agent, the read-only code checkouts and the log store. Hides loading a session once and keeping it, the greeting turn, building each prompt (the PR digest on a session's first turn, then the user's selection, the fix list and what the user decided in the UI since the last turn), the fix tools (propose, log, finish, show a file's diff) and their rules, finishing a review the same way from the button and from the agent, the read-only checkout of the PR head (at a stable path, so a session resumes after a restart), one turn at a time per PR, stopping a turn, saving after every change, and the buddy's wording (BuddyPrompts).
 * @interface view, start, send, stop, decide, finish, updateFix, removeFix, fixesMarkdown, runFixes (every PR's list of a run), subscribe (run id, repo, …) → buddy view | a result, or undefined for an unknown run or repo; idle(run, repo) waits for the running turn; close().
 * @dependsOn ui-api-contract, buddy-agent, buddy-log-store, review-fix-list
 * @rejected The buddy offering or starting a rerun: a rerun costs money and is the user's call in the UI, after the review.
 * @invariant Only agreed fixes are in the list: a proposal becomes a fix by the user's Log fix, or by log_fix after the user agreed in words.
 */
import type { BuddyContext, BuddyView, FixDraft, FixPatch, FixesMarkdown, PrReview, ReviewFix, RunFixes } from '../../contract/ui-api-contract.js';
import type { BuddyAgent, BuddyToolset } from './buddy-agent.js';
import type { BuddyLogStore } from './buddy-log-store.js';
import { BUDDY_SYSTEM_PROMPT, BuddyPrompts } from './buddy-prompts.js';
import { BuddySession } from './buddy-session.js';
import type { BuddyListener } from './buddy-session.js';
import type { CodeCheckouts } from './code-checkouts.js';
import { FixListMarkdown, FixLocator, FixRejected } from './fix-list.js';

/** Where a PR's review data and source repo come from (the review service and the engine). */
export interface BuddyPrSource {
  review(runId: string, repo: string): Promise<PrReview | undefined>;
  /** The source repo of a run's repo; undefined for an unknown run or repo. */
  repoDir(runId: string, repo: string): Promise<string | undefined>;
  /** The repos of a run, in its order; undefined for an unknown run. */
  repos(runId: string): Promise<readonly string[] | undefined>;
}

export type SendResult =
  | { readonly kind: 'accepted'; readonly view: BuddyView }
  | { readonly kind: 'busy' }
  | { readonly kind: 'empty' };

export type ChangeResult =
  | { readonly kind: 'ok'; readonly view: BuddyView }
  | { readonly kind: 'rejected'; readonly message: string };

type Turn =
  | { readonly kind: 'greeting' }
  | { readonly kind: 'message'; readonly text: string; readonly context: BuddyContext | undefined; readonly reopened: boolean };

export class ReviewBuddy {
  private readonly sessions = new Map<string, Promise<BuddySession>>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly prompts = new BuddyPrompts();
  private readonly markdown = new FixListMarkdown();
  private closed = false;

  constructor(
    private readonly source: BuddyPrSource,
    private readonly agent: BuddyAgent,
    private readonly store: BuddyLogStore,
    private readonly checkouts: CodeCheckouts,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  public async view(runId: string, repo: string): Promise<BuddyView | undefined> {
    return (await this.session(runId, repo))?.view();
  }

  /** Greets with a summary of the PR, once: a no-op when the conversation has started or a turn runs. */
  public async start(runId: string, repo: string): Promise<BuddyView | undefined> {
    const session = await this.session(runId, repo);
    if (session === undefined) {
      return undefined;
    }
    if (!session.hasStarted && !session.busy) {
      this.begin(session, { kind: 'greeting' });
    }
    return session.view();
  }

  public async send(runId: string, repo: string, text: string, context: BuddyContext | undefined, voice = false): Promise<SendResult | undefined> {
    const session = await this.session(runId, repo);
    if (session === undefined) {
      return undefined;
    }
    if (text.trim() === '') {
      return { kind: 'empty' };
    }
    if (session.busy) {
      return { kind: 'busy' };
    }
    const reopened = session.done;
    session.addUser(text.trim(), context, voice);
    this.begin(session, { kind: 'message', text, context, reopened });
    return { kind: 'accepted', view: session.view() };
  }

  /** Stops the running turn, if any. */
  public async stop(runId: string, repo: string): Promise<BuddyView | undefined> {
    const session = await this.session(runId, repo);
    session?.turn?.abort();
    await this.running.get(key(runId, repo));
    return session?.view();
  }

  /** The user's answer to a fix card. */
  public async decide(runId: string, repo: string, proposal: string, decision: 'log' | 'decline'): Promise<ChangeResult | undefined> {
    return this.change(runId, repo, async session => {
      if (decision === 'log') {
        session.logProposal(proposal, await this.locator(runId, repo), 'user');
      } else {
        session.declineProposal(proposal);
      }
    });
  }

  /**
   * Finish review, the button: the same as the agent's finish_review, but without the model. A running
   * turn is stopped first, pending cards are declined, and the done entry shows the whole fix list.
   * Finishing a review that is already done changes nothing.
   */
  public async finish(runId: string, repo: string): Promise<ChangeResult | undefined> {
    const session = await this.session(runId, repo);
    if (session === undefined) {
      return undefined;
    }
    if (session.busy) {
      session.turn?.abort();
      await this.running.get(key(runId, repo));
    }
    if (!session.done) {
      this.finishSession(session, this.prompts.finishSummary(session.fixes), 'user');
    }
    return { kind: 'ok', view: session.view() };
  }

  public async updateFix(runId: string, repo: string, fix: string, patch: FixPatch): Promise<ChangeResult | undefined> {
    return this.change(runId, repo, async session => {
      session.updateFix(fix, patch, await this.locator(runId, repo));
    });
  }

  public async removeFix(runId: string, repo: string, fix: string): Promise<ChangeResult | undefined> {
    return this.change(runId, repo, session => {
      session.removeFix(fix);
      return Promise.resolve();
    });
  }

  /** The fix list as the markdown a rerun gets (what `fixes.md` holds), with that file's path when there is one. */
  public async fixesMarkdown(runId: string, repo: string): Promise<FixesMarkdown | undefined> {
    const session = await this.session(runId, repo);
    if (session === undefined) {
      return undefined;
    }
    const view = session.view();
    const file = this.store.fixesFile?.(runId, repo);
    return { markdown: this.markdown.render({ runId, repo, fixes: view.fixes, done: view.done }), ...file !== undefined ? { file } : {} };
  }

  /** Every PR's fix list of a run, in one markdown (written to `run-fixes.md`): what Rerun with fixes gets. */
  public async runFixes(runId: string): Promise<RunFixes | undefined> {
    const names = await this.source.repos(runId);
    if (names === undefined) {
      return undefined;
    }
    const repos = [];
    for (const repo of names) {
      const session = await this.session(runId, repo);
      if (session !== undefined) {
        repos.push({ repo, fixes: session.fixes, done: session.done, started: session.hasStarted });
      }
    }
    const markdown = this.markdown.renderRun({ runId, repos });
    const file = await this.store.saveRunFixes?.(runId, markdown);
    return { runId, markdown, repos, ...file !== undefined ? { file } : {} };
  }

  /** Follows a PR's buddy; undefined for an unknown run or repo. */
  public async subscribe(runId: string, repo: string, listener: BuddyListener): Promise<{ readonly view: BuddyView; readonly stop: () => void } | undefined> {
    const session = await this.session(runId, repo);
    if (session === undefined) {
      return undefined;
    }
    return { view: session.view(), stop: session.subscribe(listener) };
  }

  /** Waits for the running turn and the saves (tests, shutdown). */
  public async idle(runId: string, repo: string): Promise<void> {
    await this.running.get(key(runId, repo));
    await (await this.sessions.get(key(runId, repo)))?.flushed();
  }

  /** Stops every turn and waits for them and the saves; the checkouts stay, so the next start resumes in them. */
  public async close(): Promise<void> {
    this.closed = true;
    for (const pending of this.sessions.values()) {
      (await pending.catch(() => undefined))?.turn?.abort();
    }
    await Promise.all([...this.running.values()]);
    for (const pending of this.sessions.values()) {
      await (await pending.catch(() => undefined))?.flushed();
    }
    await this.checkouts.close();
  }

  private async session(runId: string, repo: string): Promise<BuddySession | undefined> {
    const id = key(runId, repo);
    const known = this.sessions.get(id);
    if (known !== undefined) {
      return known;
    }
    if (await this.source.repoDir(runId, repo) === undefined) {
      return undefined;
    }
    const loading = this.sessions.get(id) ?? this.store.load(runId, repo).then(saved => new BuddySession(runId, repo, saved, this.store, this.clock));
    this.sessions.set(id, loading);
    loading.catch(() => this.sessions.delete(id));
    return loading;
  }

  private async change(runId: string, repo: string, apply: (session: BuddySession) => Promise<void>): Promise<ChangeResult | undefined> {
    const session = await this.session(runId, repo);
    if (session === undefined) {
      return undefined;
    }
    try {
      await apply(session);
    } catch (error) {
      if (error instanceof FixRejected) {
        return { kind: 'rejected', message: error.message };
      }
      throw error;
    }
    return { kind: 'ok', view: session.view() };
  }

  /** The one way a review is finished, by the button or by the agent's finish_review tool. */
  private finishSession(session: BuddySession, summary: string, by: 'user' | 'buddy'): void {
    session.finish(summary.trim() !== '' ? summary : this.prompts.finishSummary(session.fixes), by);
  }

  private async locator(runId: string, repo: string): Promise<FixLocator> {
    return new FixLocator(await this.source.review(runId, repo));
  }

  private begin(session: BuddySession, turn: Turn): void {
    const abort = new AbortController();
    session.turn = abort;
    session.setStatus('thinking');
    const id = key(session.runId, session.repo);
    const running = this.runTurn(session, turn, abort).then(async outcome => {
      await session.saveConversation();
      // Free before the status says so, so a message sent on `idle` is never refused as busy.
      session.turn = undefined;
      this.running.delete(id);
      session.setStatus(outcome.status, outcome.error);
    });
    this.running.set(id, running);
  }

  /** Runs one turn; answers the status it ends in. Never throws. */
  private async runTurn(session: BuddySession, turn: Turn, abort: AbortController): Promise<{ readonly status: 'idle' | 'error'; readonly error?: string }> {
    const notes = session.takeNotes();
    try {
      if (this.closed) {
        throw new Error('the server is shutting down');
      }
      const review = await this.source.review(session.runId, session.repo);
      const repoDir = await this.source.repoDir(session.runId, session.repo);
      if (review === undefined || repoDir === undefined) {
        throw new Error(`the review of ${session.repo} in run ${session.runId} is gone`);
      }
      const cwd = await this.checkouts.at(repoDir, review.summary.headSha);
      const first = session.sessionId === undefined;
      const prompt = turn.kind === 'greeting'
        ? this.prompts.greeting(review)
        : this.prompts.message({ review, first, text: turn.text, context: turn.context, notes, fixes: session.fixes, done: turn.reopened });
      const result = await this.agent.run({
        systemPrompt: BUDDY_SYSTEM_PROMPT,
        prompt,
        cwd,
        ...session.sessionId !== undefined ? { sessionId: session.sessionId } : {},
        recap: this.prompts.recap(review, session.history),
        tools: this.toolset(session, review),
      }, {
        text: delta => session.appendText(delta),
        toolUse: () => {
          session.closeDraft();
          session.setStatus('thinking');
        },
      }, abort.signal);
      session.closeDraft();
      if (result.sessionId !== undefined) {
        session.sessionId = result.sessionId;
      }
      if (result.ok || abort.signal.aborted) {
        return { status: 'idle' };
      }
      session.restoreNotes(notes);
      return { status: 'error', error: result.error ?? 'the buddy could not answer' };
    } catch (error) {
      session.closeDraft();
      session.restoreNotes(notes);
      return { status: 'error', error: error instanceof Error ? error.message : String(error) };
    }
  }

  private toolset(session: BuddySession, review: PrReview): BuddyToolset {
    const locator = new FixLocator(review);
    return {
      proposeFix: (draft: FixDraft) => guarded(() => {
        const id = session.propose(checkedDraft(draft));
        return `Proposed as ${id}. The user answers it with Log fix or No change; you hear which with their next message.`;
      }),
      logFix: input => guarded(() => {
        let fix: ReviewFix;
        if (input.proposal !== undefined) {
          fix = session.logProposal(input.proposal, locator, 'buddy');
        } else if (input.draft !== undefined) {
          fix = session.logDraft(input.draft, locator);
        } else {
          throw new FixRejected('pass the proposal id, or the fix with its problem, fix and priority');
        }
        return `Logged as fix #${session.fixes.findIndex(f => f.id === fix.id) + 1}.`;
      }),
      finishReview: summary => guarded(() => {
        this.finishSession(session, summary, 'buddy');
        return `The review is finished with ${session.fixes.length} fix(es). The UI shows the fix list under your summary: don't repeat it.`;
      }),
      showDiff: file => Promise.resolve(this.prompts.diff(review, file)),
    };
  }
}

/** Runs a fix tool; a rejected draft is answered as text the agent can act on, not thrown. */
function guarded(work: () => string): Promise<string> {
  try {
    return Promise.resolve(work());
  } catch (error) {
    if (error instanceof FixRejected) {
      return Promise.resolve(`Not done: ${error.message}.`);
    }
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

/** A proposal is checked like a fix, so a card never shows what the list would refuse. */
function checkedDraft(draft: FixDraft): FixDraft {
  if (draft.problem.trim() === '' || draft.fix.trim() === '') {
    throw new FixRejected('a proposal needs both the problem and the fix');
  }
  return draft;
}

function key(runId: string, repo: string): string {
  return `${runId}\0${repo}`;
}
