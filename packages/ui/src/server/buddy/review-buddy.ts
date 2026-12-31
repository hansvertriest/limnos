/**
 * @mechanic review-buddy
 * @responsibility Run the Review Buddy of one review subject (run + a PR or a step): its conversation and agreed fix list, one agent turn at a time, with every change streamed to whoever listens.
 * @hides A Facade over buddy sessions, the agent, the subject sources, the run's pipeline and the log store. Hides loading a session once and keeping it, the greeting turn, building each prompt (the subject's digest from its source's facts and the run's pipeline digest on a session's first turn, then what the message is about, the subject's comments whenever they changed, the review base whenever it differs from the one the last prompt described (a short note and the PR's digest against the new base; after a restart, when the last one described is unknown, the base restated with its digest), the fix list and what the user decided in the UI since the last turn), the fix tools (propose, log, finish, show a file's diff against the base shown, a step's transcript, read an output) and their rules, finishing a review the same way from the button and from the agent, keeping each subject's session and log under its subject key while following a PR's id (a repo's first PR is `<repo>` until its slice branch exists, then `<repo>:<n>`), one session per subject whatever the base (a request without a base reads the PR against the one last shown), one turn at a time per subject, stopping a turn, saving after every change, and the buddy's wording (BuddyPrompts, with a PR digest and a step digest).
 * @interface view, start, send, stop, decide, finish, updateFix, removeFix, fixesMarkdown, subscribe (run id, review subject, …) → buddy view | a result, or undefined for an unknown run or subject; start and send also take the review base shown (a step subject ignores it; a base the run doesn't offer throws ReviewBaseUnavailable); runFixes(run) → every started subject's list of the run, a section per subject; commentsChanged(run, subject) after a subject's comments were saved; idle(run, subject) waits for the running turn; close().
 * @dependsOn ui-api-contract, buddy-agent, buddy-log-store, review-fix-list, buddy-pipeline-context, subject-sources, review-subject, review-base
 * @rejected The buddy offering or starting a rerun: a rerun costs money and is the user's call in the UI, after the review.
 * @invariant Only agreed fixes are in the list: a proposal becomes a fix by the user's Log fix, or by log_fix after the user agreed in words.
 */
import { parseSubjectKey, subjectKey } from '../../contract/ui-api-contract.js';
import type { BuddyContext, BuddyView, FixDraft, FixPatch, FixesMarkdown, ReviewBase, ReviewFix, RunFixes, RunFixesStep, SuggestedPipeline } from '../../contract/ui-api-contract.js';
import type { BuddyAgent, BuddyToolset } from './buddy-agent.js';
import type { BuddyLogStore, SavedBuddyLog } from './buddy-log-store.js';
import { BuddyPrompts } from './buddy-prompts.js';
import type { SubjectDigest } from './buddy-prompts.js';
import { BuddySession } from './buddy-session.js';
import type { BuddyListener } from './buddy-session.js';
import type { CodeCheckouts } from './code-checkouts.js';
import { FixListMarkdown, FixRejected, retiedFixes } from './fix-list.js';
import type { FixStepLocator } from './fix-list.js';
import type { RunPipeline } from './run-pipeline.js';
import { SubjectSources } from './subject-sources.js';
import type { BuddyPrSource, BuddyStepSource, SubjectSource } from './subject-sources.js';

export type { BuddyComments, BuddyPipelineFixes, BuddyPipelines, BuddyPr, BuddyPrSource, BuddyStepSource } from './subject-sources.js';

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
  private readonly subjects: SubjectSources;
  private closed = false;

  /**
   * `source`: the PRs and the run's pipeline; `checkouts`: where a PR's buddy reads its head;
   * `steps`: a step's review data, without which a step has no buddy. Every method takes a subject
   * by its key (review-subject): a PR's id or key as before, `~steps/<path>` for a step.
   */
  constructor(
    private readonly source: BuddyPrSource,
    private readonly agent: BuddyAgent,
    private readonly store: BuddyLogStore,
    checkouts: CodeCheckouts,
    private readonly clock: () => Date = () => new Date(),
    steps?: BuddyStepSource,
  ) {
    this.subjects = new SubjectSources({ pr: source, checkouts, ...steps !== undefined ? { steps } : {} });
  }

  public async view(runId: string, subject: string): Promise<BuddyView | undefined> {
    return (await this.session(runId, subject))?.view();
  }

  /** Greets with a summary of the subject, once: a no-op when the conversation has started or a turn runs. */
  public async start(runId: string, subject: string, base?: ReviewBase): Promise<BuddyView | undefined> {
    const opened = await this.open(runId, subject, base);
    if (opened === undefined) {
      return undefined;
    }
    const { session, source } = opened;
    if (!session.hasStarted && !session.busy) {
      this.begin(session, source, { kind: 'greeting' });
    }
    return session.view();
  }

  /** `base`: the review base the user shows the PR against (ignored for a step). */
  public async send(runId: string, subject: string, text: string, context: BuddyContext | undefined, voice = false, base?: ReviewBase): Promise<SendResult | undefined> {
    const opened = await this.open(runId, subject, base);
    if (opened === undefined) {
      return undefined;
    }
    const { session, source } = opened;
    if (text.trim() === '') {
      return { kind: 'empty' };
    }
    if (session.busy) {
      return { kind: 'busy' };
    }
    const reopened = session.done;
    const about = source.checkContext(context);
    session.addUser(text.trim(), about, voice);
    this.begin(session, source, { kind: 'message', text, context: about, reopened });
    return { kind: 'accepted', view: session.view() };
  }

  /** Stops the running turn, if any. */
  public async stop(runId: string, subject: string): Promise<BuddyView | undefined> {
    const session = await this.session(runId, subject);
    session?.turn?.abort();
    if (session !== undefined) {
      await this.running.get(sessionKey(runId, session.key));
    }
    return session?.view();
  }

  /** The user's answer to a fix card. */
  public async decide(runId: string, subject: string, proposal: string, decision: 'log' | 'decline'): Promise<ChangeResult | undefined> {
    return this.change(runId, subject, async (session, source) => {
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
        session.logProposal(proposal, await this.locator(runId, source), 'user');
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
  public async finish(runId: string, subject: string): Promise<ChangeResult | undefined> {
    const session = await this.session(runId, subject);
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

  public async updateFix(runId: string, subject: string, fix: string, patch: FixPatch): Promise<ChangeResult | undefined> {
    return this.change(runId, subject, async (session, source) => {
      const current = session.fixes.find(f => f.id === fix);
      if (current?.pipeline !== undefined && patch.pipeline !== undefined) {
        await this.checkPipeline(runId, { ...current, pipeline: { ...current.pipeline, ...definedOnly(patch.pipeline) } });
      }
      session.updateFix(fix, patch, await this.locator(runId, source));
    });
  }

  /** Save to project file: writes a pipeline fix's change into the project's pipeline or context file. */
  public async saveFixToProject(runId: string, subject: string, fix: string): Promise<{ readonly kind: 'saved'; readonly file: string } | { readonly kind: 'rejected'; readonly message: string } | undefined> {
    const session = await this.session(runId, subject);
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

  public async removeFix(runId: string, subject: string, fix: string): Promise<ChangeResult | undefined> {
    return this.change(runId, subject, session => {
      session.removeFix(fix);
      return Promise.resolve();
    });
  }

  /** The fix list as the markdown a rerun gets (what `fixes.md` holds), with that file's path when there is one. */
  public async fixesMarkdown(runId: string, subject: string): Promise<FixesMarkdown | undefined> {
    const session = await this.session(runId, subject);
    if (session === undefined) {
      return undefined;
    }
    const view = session.view();
    const file = this.store.fixesFile?.(runId, session.key);
    return { markdown: this.markdown.render({ runId, title: session.title, fixes: view.fixes, done: view.done }), ...file !== undefined ? { file } : {} };
  }

  /** Every started subject's fix list of a run, in one markdown (written to `run-fixes.md`): a section per step in run order, then per PR. What Rerun with fixes gets. */
  public async runFixes(runId: string): Promise<RunFixes | undefined> {
    const listed = await this.subjects.runSubjects(runId, await this.store.subjects(runId));
    if (listed === undefined) {
      return undefined;
    }
    const prs = [];
    for (const subject of listed.prs) {
      const session = await this.session(runId, subjectKey(subject));
      if (session !== undefined) {
        prs.push({ pr: session.pr, repo: session.repo, title: session.title, fixes: session.fixes, done: session.done, started: session.hasStarted });
      }
    }
    const steps = await this.stepFixes(runId, listed.steps);
    const markdown = this.markdown.renderRun({ runId, prs, steps: steps.map(step => ({ title: step.label, fixes: step.fixes, done: step.done })) });
    const file = await this.store.saveRunFixes?.(runId, markdown);
    const suggestedPipeline = await this.suggestedPipeline(runId, [...steps, ...prs].flatMap(list => list.fixes));
    return { runId, markdown, prs, steps, ...file !== undefined ? { file } : {}, ...suggestedPipeline !== undefined ? { suggestedPipeline } : {} };
  }

  /** The fix list of every step whose review started (a conversation or a fix), in run order, as saved. */
  private async stepFixes(runId: string, paths: readonly string[]): Promise<RunFixesStep[]> {
    if (paths.length === 0) {
      return [];
    }
    const order = (await this.pipeline(runId))?.nodes.map(node => node.path) ?? [];
    const rank = (path: string): number => (order.includes(path) ? order.indexOf(path) : order.length);
    const steps: RunFixesStep[] = [];
    for (const path of [...paths].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
      const key = subjectKey({ kind: 'step', path });
      await (await this.loaded(runId, key))?.flushed();
      const saved = await this.saved(runId, key);
      const started = saved.conversation.entries.length > 0;
      if (started || saved.fixes.fixes.length > 0) {
        steps.push({ path, label: this.subjects.stepLabel(path), fixes: saved.fixes.fixes, done: saved.fixes.done, started });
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

  /** The user changed their comments of a subject (by its key): a loaded buddy tells its listeners the new count (and a step's output review). The next turn reads the text. */
  public async commentsChanged(runId: string, key: string): Promise<void> {
    const session = await this.loaded(runId, key);
    if (session === undefined) {
      return;
    }
    const source = await this.sourceOf(runId, key);
    if (source !== undefined) {
      session.setComments(await source.comments());
    }
  }

  /** Follows a subject's buddy; undefined for an unknown run or subject. */
  public async subscribe(runId: string, subject: string, listener: BuddyListener): Promise<{ readonly view: BuddyView; readonly stop: () => void } | undefined> {
    const session = await this.session(runId, subject);
    if (session === undefined) {
      return undefined;
    }
    return { view: session.view(), stop: session.subscribe(listener) };
  }

  /** Waits for the running turn and the saves (tests, shutdown). */
  public async idle(runId: string, subject: string): Promise<void> {
    const session = await this.session(runId, subject);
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
    await this.subjects.close();
  }

  private async session(runId: string, subject: string): Promise<BuddySession | undefined> {
    return (await this.open(runId, subject))?.session;
  }

  /**
   * The session of a subject (by its key, or a PR by its id), loaded once and kept under its subject
   * key, with the subject's source as it is now; the session takes the subject's name from it. A
   * PR's source reads it against `base`, else the base last shown, else the run's default.
   */
  private async open(runId: string, subject: string, base?: ReviewBase): Promise<{ readonly session: BuddySession; readonly source: SubjectSource } | undefined> {
    const asked = await this.sourceOf(runId, subject, base);
    if (asked === undefined) {
      return undefined;
    }
    const id = sessionKey(runId, asked.key);
    let loading = this.sessions.get(id);
    if (loading === undefined) {
      loading = this.saved(runId, asked.key).then(saved => new BuddySession(runId, asked.key, asked.name, saved, this.store, this.clock));
      this.sessions.set(id, loading);
      loading.catch(() => this.sessions.delete(id));
    }
    const session = await loading;
    let source = asked;
    if (source.name.subject.kind === 'pr') {
      if (base !== undefined) {
        session.shownBase = base;
      } else if (session.shownBase !== undefined) {
        source = await this.sourceOf(runId, subject, session.shownBase) ?? source;
      }
    }
    session.rename(source.name);
    session.setComments(await source.comments());
    return { session, source };
  }

  /** A loaded session by its subject key; undefined when none is loaded. */
  private async loaded(runId: string, key: string): Promise<BuddySession | undefined> {
    const loading = this.sessions.get(sessionKey(runId, key));
    return loading === undefined ? undefined : loading.catch(() => undefined);
  }

  private sourceOf(runId: string, subject: string, base?: ReviewBase): Promise<SubjectSource | undefined> {
    const ref = parseSubjectKey(subject);
    return ref === undefined ? Promise.resolve(undefined) : this.subjects.sourceFor(runId, ref, base);
  }

  private async change(runId: string, subject: string, apply: (session: BuddySession, source: SubjectSource) => Promise<void>): Promise<ChangeResult | undefined> {
    const opened = await this.open(runId, subject);
    if (opened === undefined) {
      return undefined;
    }
    try {
      await apply(opened.session, opened.source);
    } catch (error) {
      if (error instanceof FixRejected) {
        return { kind: 'rejected', message: error.message };
      }
      throw error;
    }
    return { kind: 'ok', view: opened.session.view() };
  }

  /** The one way a review is finished, by the button or by the agent's finish_review tool. */
  private finishSession(session: BuddySession, summary: string, by: 'user' | 'buddy'): void {
    session.finish(summary.trim() !== '' ? summary : this.prompts.finishSummary(session.fixes), by);
  }

  private async locator(runId: string, source: SubjectSource): Promise<FixStepLocator> {
    return source.locator(await this.pipeline(runId));
  }

  private begin(session: BuddySession, source: SubjectSource, turn: Turn): void {
    const abort = new AbortController();
    session.turn = abort;
    session.setStatus('thinking');
    const id = sessionKey(session.runId, session.key);
    const running = this.runTurn(session, source, turn, abort).then(async outcome => {
      await session.saveConversation();
      // Free before the status says so, so a message sent on `idle` is never refused as busy.
      session.turn = undefined;
      this.running.delete(id);
      session.setStatus(outcome.status, outcome.error);
    });
    this.running.set(id, running);
  }

  /** Runs one turn; answers the status it ends in. Never throws. */
  private async runTurn(session: BuddySession, source: SubjectSource, turn: Turn, abort: AbortController): Promise<{ readonly status: 'idle' | 'error'; readonly error?: string }> {
    const notes = session.takeNotes();
    try {
      if (this.closed) {
        throw new Error('the server is shutting down');
      }
      const run = this.source.pipelines !== undefined ? await this.pipeline(session.runId) : undefined;
      const [digest, cwd, readRoots, comments, locator] = await Promise.all([
        source.digest(run), source.workFolder(), source.readRoots(run), source.comments(), source.locator(run),
      ]);
      if (abort.signal.aborted) {
        // Stopped (or closing) before the agent started: nothing to wait for.
        return { status: 'idle' };
      }
      const first = session.sessionId === undefined;
      session.setComments(comments);
      // The comments go in once, then again only when the user changed them (a fresh session hears them anew).
      const changed = first || comments.text !== (session.sentComments ?? '');
      // The base goes in with the digest, then again (a note and the digest under it) once the user switched it.
      const base = digest.base()?.asked;
      const baseNote = base === undefined || base === session.describedBase ? undefined : session.describedBase === undefined ? 'restated' : 'switched';
      const prompt = turn.kind === 'greeting'
        ? this.prompts.greeting(digest, comments.text, run)
        : this.prompts.message({
          digest, first, text: turn.text, context: turn.context, notes, fixes: session.fixes, done: turn.reopened,
          comments: comments.text, commentsChanged: changed, ...baseNote !== undefined ? { baseNote } : {}, ...run !== undefined ? { run } : {},
        });
      const result = await this.agent.run({
        systemPrompt: source.systemPrompt,
        prompt,
        cwd,
        ...readRoots !== undefined ? { readRoots } : {},
        ...session.sessionId !== undefined ? { sessionId: session.sessionId } : {},
        recap: this.prompts.recap(digest, session.history, run),
        tools: this.toolset(session, digest, locator),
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
        session.describedBase = base;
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

  private toolset(session: BuddySession, digest: SubjectDigest, locator: FixStepLocator): BuddyToolset {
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
      showDiff: file => Promise.resolve(digest.diff(file)),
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

  /** A subject's saved log, its untied pipeline fixes (saved before fixes named their steps) tied to the step they change. */
  private async saved(runId: string, key: string): Promise<SavedBuddyLog> {
    const saved = await this.store.load(runId, key);
    if (!saved.fixes.fixes.some(fix => fix.pipeline !== undefined && fix.steps.length === 0)) {
      return saved;
    }
    const pipeline = (await this.pipeline(runId))?.pipeline;
    return { ...saved, fixes: { ...saved.fixes, fixes: retiedFixes(saved.fixes.fixes, pipeline) } };
  }

  /** The run's pipeline, or undefined when it can't be read (the buddy then knows only the subject). */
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

function sessionKey(runId: string, key: string): string {
  return `${runId}\0${key}`;
}
