/**
 * @mechanic review-buddy
 * @responsibility Run the Review Buddy of one PR (run + PR id): its conversation and agreed fix list, one agent turn at a time, with every change streamed to whoever listens.
 * @hides A Facade over buddy sessions, the agent, the read-only code checkouts, the run's pipeline and the log store. Hides loading a session once and keeping it, the greeting turn, building each prompt (the PR digest and the run's pipeline digest on a session's first turn, then what the message is about (a dyffle comment it names), the user's dyffle comments whenever they changed, the fix list and what the user decided in the UI since the last turn), the fix tools (propose, log, finish, show a file's diff, a step's transcript) and their rules, what the agent may read besides the checkout (the run's pipeline snapshot, inputs and outputs), finishing a review the same way from the button and from the agent, the read-only checkout of the PR head (at a stable path, so a session resumes after a restart), keeping each PR's session and log under its stable key while following its id (a repo's first PR is `<repo>` until its slice branch exists, then `<repo>:<n>`), one turn at a time per PR, stopping a turn, saving after every change, and the buddy's wording (BuddyPrompts).
 * @interface view, start, send, stop, decide, finish, updateFix, removeFix, fixesMarkdown, runFixes (every started subject's list of a run: a section per step in run order, then per PR), subscribe (run id, PR id, …) → buddy view | a result, or undefined for an unknown run or PR; commentsSaved(run, key) after dyffle's page saved the PR's comments; idle(run, pr) waits for the running turn; close().
 * @dependsOn ui-api-contract, buddy-agent, buddy-log-store, review-fix-list, buddy-pipeline-context
 * @rejected The buddy offering or starting a rerun: a rerun costs money and is the user's call in the UI, after the review.
 * @invariant Only agreed fixes are in the list: a proposal becomes a fix by the user's Log fix, or by log_fix after the user agreed in words.
 */
import { stepPathCodec } from '@limnos/engine';
import { subjectKey } from '../../contract/ui-api-contract.js';
import type { BuddyContext, BuddyView, FixDraft, FixPatch, FixesMarkdown, PipelineChange, PrReview, ReviewFix, RunFixes, RunFixesStep, SuggestedPipeline } from '../../contract/ui-api-contract.js';
import type { BuddyAgent, BuddyToolset } from './buddy-agent.js';
import type { BuddyLogStore } from './buddy-log-store.js';
import { BUDDY_SYSTEM_PROMPT, BuddyPrompts, PrDigest } from './buddy-prompts.js';
import { BuddySession } from './buddy-session.js';
import type { BuddyListener, BuddyPrName } from './buddy-session.js';
import type { CodeCheckouts } from './code-checkouts.js';
import { FixListMarkdown, FixLocator, FixRejected } from './fix-list.js';
import type { RunPipeline } from './run-pipeline.js';

/** One PR as the buddy needs it: how it is named now, its stable key and its repo's source folder. */
export interface BuddyPr extends BuddyPrName {
  /** What its log is stored under: stable for the whole run, while its id may change once. */
  readonly key: string;
  readonly repoDir: string;
}

/** Where a PR's review data and source repo come from (the review service and the engine). */
export interface BuddyPrSource {
  review(runId: string, pr: string): Promise<PrReview | undefined>;
  /** A PR by its id (or its key); undefined for an unknown run or PR. */
  pr(runId: string, id: string): Promise<BuddyPr | undefined>;
  /** The PR ids of a run, in its order; undefined for an unknown run. */
  prs(runId: string): Promise<readonly string[] | undefined>;
  /** The user's dyffle comments on a PR (by its key): as text for the prompt ('' for none) and how many line comments. */
  comments(runId: string, key: string): BuddyComments;
  /** The run's pipeline as it ran (RunPipelines); without it the buddy knows only the PR. */
  readonly pipelines?: BuddyPipelines;
  /** Checks and applies pipeline fixes (SuggestedPipelines); without it (or the pipeline) a pipeline fix is refused. */
  readonly pipelineFixes?: BuddyPipelineFixes;
}

/** What the buddy does with pipeline fixes: check one, build the run's suggested pipeline, save one into the project. */
export interface BuddyPipelineFixes {
  /** Throws FixRejected with the reason when the change doesn't apply to the snapshot or breaks the pipeline. */
  check(run: RunPipeline, change: PipelineChange): Promise<void>;
  build(run: RunPipeline, fixes: readonly ReviewFix[]): Promise<SuggestedPipeline>;
  /** The project file written, relative to the project root; throws FixRejected. */
  saveToProject(run: RunPipeline, change: PipelineChange): Promise<string>;
}

/** Where the buddy reads its run's pipeline: the digest's facts, what it may read, a step's transcript. */
export interface BuddyPipelines {
  load(runId: string): Promise<RunPipeline | undefined>;
  readRoots(run: RunPipeline): string[];
  transcript(runId: string, step: string): Promise<string>;
}

/** A PR's dyffle comments as the buddy reads them. */
export interface BuddyComments {
  readonly text: string;
  readonly count: number;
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
    if (session !== undefined) {
      await this.running.get(sessionKey(runId, session.key));
    }
    return session?.view();
  }

  /** The user's answer to a fix card. */
  public async decide(runId: string, repo: string, proposal: string, decision: 'log' | 'decline'): Promise<ChangeResult | undefined> {
    return this.change(runId, repo, async session => {
      if (decision === 'log') {
        const draft = session.proposal(proposal)?.draft;
        if (draft !== undefined && session.proposal(proposal)?.state === 'pending') {
          try {
            await this.checkPipeline(runId, draft);
          } catch (error) {
            if (error instanceof FixRejected) {
              session.refuseProposal(proposal, error.message);
            }
            throw error;
          }
        }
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
      await this.running.get(sessionKey(runId, session.key));
    }
    if (!session.done) {
      this.finishSession(session, this.prompts.finishSummary(session.fixes), 'user');
    }
    return { kind: 'ok', view: session.view() };
  }

  public async updateFix(runId: string, repo: string, fix: string, patch: FixPatch): Promise<ChangeResult | undefined> {
    return this.change(runId, repo, async session => {
      const current = session.fixes.find(f => f.id === fix);
      if (current?.pipeline !== undefined && patch.pipeline !== undefined) {
        await this.checkPipeline(runId, { ...current, pipeline: { ...current.pipeline, ...definedOnly(patch.pipeline) } });
      }
      session.updateFix(fix, patch, await this.locator(runId, repo));
    });
  }

  /** Save to project file: writes a pipeline fix's change into the project's pipeline or context file. */
  public async saveFixToProject(runId: string, repo: string, fix: string): Promise<{ readonly kind: 'saved'; readonly file: string } | { readonly kind: 'rejected'; readonly message: string } | undefined> {
    const session = await this.session(runId, repo);
    if (session === undefined) {
      return undefined;
    }
    const change = session.fixes.find(f => f.id === fix)?.pipeline;
    if (change === undefined) {
      return { kind: 'rejected', message: `no pipeline fix ${fix}` };
    }
    const run = await this.pipeline(runId);
    if (run === undefined || this.source.pipelineFixes === undefined) {
      return { kind: 'rejected', message: 'the run\'s pipeline is not available' };
    }
    try {
      return { kind: 'saved', file: await this.source.pipelineFixes.saveToProject(run, change) };
    } catch (error) {
      if (error instanceof FixRejected) {
        return { kind: 'rejected', message: error.message };
      }
      throw error;
    }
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
    const file = this.store.fixesFile?.(runId, session.key);
    return { markdown: this.markdown.render({ runId, title: session.title, fixes: view.fixes, done: view.done }), ...file !== undefined ? { file } : {} };
  }

  /** Every PR's fix list of a run, in one markdown with a section per PR (written to `run-fixes.md`): what Rerun with fixes gets. */
  public async runFixes(runId: string): Promise<RunFixes | undefined> {
    const ids = await this.source.prs(runId);
    if (ids === undefined) {
      return undefined;
    }
    const prs = [];
    for (const id of ids) {
      const session = await this.session(runId, id);
      if (session !== undefined) {
        prs.push({ pr: session.pr, repo: session.repo, title: session.title, fixes: session.fixes, done: session.done, started: session.hasStarted });
      }
    }
    const steps = await this.stepFixes(runId);
    const markdown = this.markdown.renderRun({ runId, prs, steps: steps.map(step => ({ title: step.label, fixes: step.fixes, done: step.done })) });
    const file = await this.store.saveRunFixes?.(runId, markdown);
    const suggestedPipeline = await this.suggestedPipeline(runId, [...steps, ...prs].flatMap(list => list.fixes));
    return { runId, markdown, prs, steps, ...file !== undefined ? { file } : {}, ...suggestedPipeline !== undefined ? { suggestedPipeline } : {} };
  }

  /** The fix list of every step whose review started (a conversation or a fix), in run order. */
  private async stepFixes(runId: string): Promise<RunFixesStep[]> {
    const paths = (await this.store.subjects(runId)).flatMap(subject => (subject.kind === 'step' ? [subject.path] : []));
    if (paths.length === 0) {
      return [];
    }
    const order = (await this.pipeline(runId))?.nodes.map(node => node.path) ?? [];
    const rank = (path: string): number => (order.includes(path) ? order.indexOf(path) : order.length);
    const steps: RunFixesStep[] = [];
    for (const path of [...paths].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
      const saved = await this.store.load(runId, subjectKey({ kind: 'step', path }));
      const started = saved.conversation.entries.length > 0;
      if (started || saved.fixes.fixes.length > 0) {
        steps.push({ path, label: stepLabel(path), fixes: saved.fixes.fixes, done: saved.fixes.done, started });
      }
    }
    return steps;
  }

  /** With a pipeline fix in the run's lists (steps, then PRs in PR order): the suggested pipeline built from them; undefined without one. */
  private async suggestedPipeline(runId: string, fixes: readonly ReviewFix[]): Promise<SuggestedPipeline | undefined> {
    if (!fixes.some(fix => fix.pipeline !== undefined)) {
      return undefined;
    }
    const run = await this.pipeline(runId);
    if (run === undefined || this.source.pipelineFixes === undefined) {
      return { dir: '', fixes: fixes.filter(fix => fix.pipeline !== undefined).length, steps: [], diff: '', error: 'the run\'s pipeline is not available, so its pipeline fixes can\'t be applied' };
    }
    return this.source.pipelineFixes.build(run, fixes);
  }

  /** The user saved their dyffle comments of a PR (by its key): a loaded buddy tells its listeners the new count. The next turn reads the text. */
  public async commentsSaved(runId: string, key: string): Promise<void> {
    const loading = this.sessions.get(sessionKey(runId, key));
    const session = loading === undefined ? undefined : await loading.catch(() => undefined);
    session?.setComments(this.source.comments(runId, key).count);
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
  public async idle(runId: string, pr: string): Promise<void> {
    const session = await this.session(runId, pr);
    if (session === undefined) {
      return;
    }
    await this.running.get(sessionKey(runId, session.key));
    await session.flushed();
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

  /** The session of a PR by its id (or key), loaded once and kept under the PR's key; it takes the PR's name as it is now. */
  private async session(runId: string, pr: string): Promise<BuddySession | undefined> {
    const found = await this.source.pr(runId, pr);
    if (found === undefined) {
      return undefined;
    }
    const name: BuddyPrName = { id: found.id, repo: found.repo, title: found.title };
    const id = sessionKey(runId, found.key);
    let loading = this.sessions.get(id);
    if (loading === undefined) {
      loading = this.store.load(runId, found.key).then(saved => new BuddySession(runId, found.key, name, saved, this.store, this.clock));
      this.sessions.set(id, loading);
      loading.catch(() => this.sessions.delete(id));
    }
    const session = await loading;
    session.rename(name);
    session.setComments(this.source.comments(runId, found.key).count);
    return session;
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
    return new FixLocator(await this.source.review(runId, repo), (await this.pipeline(runId))?.pipeline);
  }

  private begin(session: BuddySession, turn: Turn): void {
    const abort = new AbortController();
    session.turn = abort;
    session.setStatus('thinking');
    const id = sessionKey(session.runId, session.key);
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
      const review = await this.source.review(session.runId, session.pr);
      const pr = await this.source.pr(session.runId, session.pr);
      if (review === undefined || pr === undefined) {
        throw new Error(`the review of ${session.title} in run ${session.runId} is gone`);
      }
      const cwd = await this.checkouts.at(pr.repoDir, review.summary.headSha);
      const run = this.source.pipelines !== undefined ? await this.pipeline(session.runId) : undefined;
      const first = session.sessionId === undefined;
      const comments = this.source.comments(session.runId, session.key);
      session.setComments(comments.count);
      // The comments go in once, then again only when the user changed them (a fresh session hears them anew).
      const changed = first || comments.text !== (session.sentComments ?? '');
      const digest = new PrDigest(review, this.prompts);
      const prompt = turn.kind === 'greeting'
        ? this.prompts.greeting(digest, comments.text, run)
        : this.prompts.message({
          digest, first, text: turn.text, context: turn.context, notes, fixes: session.fixes, done: turn.reopened,
          comments: comments.text, commentsChanged: changed, ...run !== undefined ? { run } : {},
        });
      const result = await this.agent.run({
        systemPrompt: BUDDY_SYSTEM_PROMPT,
        prompt,
        cwd,
        ...run !== undefined && this.source.pipelines !== undefined ? { readRoots: this.source.pipelines.readRoots(run) } : {},
        ...session.sessionId !== undefined ? { sessionId: session.sessionId } : {},
        recap: this.prompts.recap(digest, session.history, run),
        tools: this.toolset(session, review, run),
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
      if (result.ok) {
        session.sentComments = comments.text;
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

  private toolset(session: BuddySession, review: PrReview, run: RunPipeline | undefined): BuddyToolset {
    const locator = new FixLocator(review, run?.pipeline);
    return {
      proposeFix: (draft: FixDraft) => guarded(async () => {
        const clean = session.checkDraft(checkedDraft(draft));
        await this.checkPipeline(session.runId, clean);
        const id = session.propose(clean);
        return `Proposed as ${id}. The user answers it with Log fix or No change; you hear which with their next message.`;
      }),
      logFix: input => guarded(async () => {
        let fix: ReviewFix;
        if (input.proposal !== undefined) {
          const proposal = session.proposal(input.proposal);
          if (proposal?.state === 'pending') {
            await this.checkPipeline(session.runId, proposal.draft);
          }
          fix = session.logProposal(input.proposal, locator, 'buddy');
        } else if (input.draft !== undefined) {
          const clean = session.checkDraft(input.draft);
          await this.checkPipeline(session.runId, clean);
          fix = session.logDraft(clean, locator);
        } else {
          throw new FixRejected('pass the proposal id, or the fix with its problem, fix and priority');
        }
        return `Logged as fix #${session.fixes.findIndex(f => f.id === fix.id) + 1}.`;
      }),
      finishReview: summary => guarded(() => {
        this.finishSession(session, summary, 'buddy');
        return Promise.resolve(`The review is finished with ${session.fixes.length} fix(es). The UI shows the fix list under your summary: don't repeat it.`);
      }),
      showDiff: file => Promise.resolve(this.prompts.diff(review, file)),
      stepTranscript: step => this.source.pipelines?.transcript(session.runId, step) ?? Promise.resolve('The run\'s transcripts are not available.'),
    };
  }

  /** A pipeline fix's change must apply to the run's snapshot and keep the pipeline valid; a code fix passes. */
  private async checkPipeline(runId: string, draft: FixDraft): Promise<void> {
    if (draft.pipeline === undefined) {
      return;
    }
    const run = await this.pipeline(runId);
    if (run === undefined || this.source.pipelineFixes === undefined) {
      throw new FixRejected('the run\'s pipeline is not available, so a pipeline fix can\'t be checked');
    }
    await this.source.pipelineFixes.check(run, draft.pipeline);
  }

  /** The run's pipeline, or undefined when it can't be read (the buddy then knows only the PR). */
  private async pipeline(runId: string): Promise<RunPipeline | undefined> {
    try {
      return await this.source.pipelines?.load(runId);
    } catch {
      return undefined;
    }
  }
}

/** Runs a fix tool; a rejected draft is answered as text the agent can act on, not thrown. */
async function guarded(work: () => Promise<string>): Promise<string> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FixRejected) {
      return `Not done: ${error.message}.`;
    }
    throw error instanceof Error ? error : new Error(String(error));
  }
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** A proposal is checked like a fix, so a card never shows what the list would refuse. */
function checkedDraft(draft: FixDraft): FixDraft {
  if (draft.problem.trim() === '' || draft.fix.trim() === '') {
    throw new FixRejected('a proposal needs both the problem and the fix');
  }
  return draft;
}

/** A step's user form (`build:02/implement`) from its storage path; the path itself when it doesn't parse. */
function stepLabel(path: string): string {
  const parsed = stepPathCodec.parseStorage(path);
  return parsed.ok ? stepPathCodec.format(parsed.value, 'user') : path;
}

function sessionKey(runId: string, prKey: string): string {
  return `${runId}\0${prKey}`;
}
