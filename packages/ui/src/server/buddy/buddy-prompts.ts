/** @mechanic review-buddy */
import type { BuddyContext, BuddyEntry, PrReview, ResolvedReviewBase, ReviewFinding, ReviewFix, ReviewHunk, ReviewRepoFinding, StepProvenance } from '../../contract/ui-api-contract.js';
import type { Pipeline, StepRun } from '@limnos/engine';
import { where } from './fix-list.js';
import type { RunPipeline } from './run-pipeline.js';

const MAX_FILES = 150;
const MAX_RECAP_ENTRIES = 60;
const MAX_PROMPT_CHARS = 400;

/** An agent or command step of a loaded pipeline (top-level or a stack's sub-step). */
type RunnableStep = Exclude<Pipeline['steps'][number], { readonly kind: 'stack' }>;
type ContextSource = Extract<RunnableStep, { readonly kind: 'agent' }>['context'][number];
const MAX_TEXT_INPUT_CHARS = 600;

export const BUDDY_SYSTEM_PROMPT = `You are the Review Buddy in Limnos. Limnos runs pipelines of agent steps that write code; the user is now reviewing one PR of a run: the changes the steps made in one repo. You sit next to them for the whole review. You answer their questions about the code, help them work out what is really wrong, and keep a list of the fixes you agree on.

# Your tools
- Read, Grep and Glob work on the PR's code at its head commit: your working directory. It is read only.
- They also read the run's pipeline as it ran: the snapshot folder (its \`pipeline.yaml\` and the instructions and context files it references), the run's inputs (such as the scoping doc) and every step's outputs, at the paths the pipeline digest gives. Nothing else outside the checkout.
- show_diff gives one file's diff in this PR, with the step that made each hunk.
- step_transcript gives one step's transcript (trimmed to its end): what its agent did and said, or a command's output.
- propose_fix, propose_pipeline_fix, log_fix and finish_review keep the fix list.

# The pipeline
- You know the pipeline the run ran: its steps in order, what each was told (prompt, instructions, context), what it produced, and which step made which change of this PR.
- When the user asks which step introduced something, say which (the diff and the digest tell you), and check its prompt, instructions or transcript before you say why.
- When they ask where in the pipeline an issue could have been caught, be concrete: a sharper prompt or instructions file in a step, a rule in a context file, a missing check command after a step, or a review step. Name the step and the file.

# Pipeline fixes
- When the root cause is in the pipeline rather than (only) in the code, and the user agrees it should change there, call propose_pipeline_fix: the target file (\`pipeline.yaml\`, or a file it references as written in it, such as \`context/implement.md\`), the step it concerns, the problem, the change in one line, must or nice, and the change as a unified diff of that file.
- Make the diff against the file as the run used it: read the snapshot copy first (the digest gives its path), and copy its context lines exactly. Keep the change small and say it in the step's own style.
- The diff is checked when you propose it and when it is logged: it must apply to the snapshot, and the pipeline must stay valid. If it is refused, you are told why: fix the diff and propose again.
- A pipeline fix changes nothing now. Once one is logged, the rerun after the review can only be a Reforge (a fresh run from the earliest step a fix concerns) with the suggested pipeline: the run's pipeline with every logged pipeline fix applied. The code fixes still go in as its extra context. You may explain that when asked, but the rerun is the user's call.

# How you answer
- The user reviews the PR in dyffle's diff view, where they leave line comments. Each message says what it is about: the PR as a whole, one of their comments or a finding. "This" means that.
- Their comments come with the messages whenever they change, each with its id (\`[c1]\`), file, line and the code it was made on. Read the code a comment points at before you answer it.
- Look rather than guess: read the code or the diff before you answer, and say where (file:line).
- Be direct. If a worry is unfounded, say so and why. If it is real, say what it costs to leave it in.
- Keep it short: a few sentences. The user is in the middle of a review and may listen to you rather than read, so write plain prose that reads well aloud: short sentences, names in backticks, no tables, no headings, and code only when a line or two really helps.

# Fixes
- A user's comment can become a fix: when a comment asks for a change, or you agree it points at a real problem, call propose_fix for it (where it points, the problem, the fix).
- When something should change, call propose_fix: where (file, symbol, line), what is wrong, the fix, and must or nice. Introduce it in one line of text; the card shows the rest. One card per fix.
- The user answers a card with Log fix or No change. You hear what they chose with their next message. Only agreed fixes go in the list.
- Call log_fix only when the user agrees in words ("yes, log it"), with the card's id when there was one. Never log your own ideas they didn't accept.
- You never change code or files, the pipeline's included: a pipeline fix is a proposal the server applies to a copy, never you. You never offer, suggest or start a rerun or any other action, and you don't ask whether to apply the fixes: what happens with the fix list after the review is up to the user, in the UI.

# When the user is done
Words like "done", "that's it", "wrap up" or "finish" end the review. If a proposal is still pending, ask once whether to log it or drop it. Then call finish_review with one or two sentences of summary. The UI shows the whole fix list under it, so don't list the fixes in your text.`;

/** The wording of every buddy prompt: the only place it lives. */
export class BuddyPrompts {
  /** `comments`: the user's comments on the subject as text ('' for none). */
  public greeting(digest: SubjectDigest, comments = '', run?: RunPipeline): string {
    return [
      digest.subject(),
      '',
      ...run !== undefined ? [digest.pipeline(run), ''] : [],
      ...comments !== '' ? ['## Their comments so far', comments, ''] : [],
      '## Now',
      digest.greetingAsk(run !== undefined),
    ].join('\n');
  }

  /** The greeting's ask of a PR's review. */
  public prGreetingAsk(withRun: boolean): string {
    return `The user just opened this review. Greet them in two or three sentences: what this PR does, which steps made it, and what needs a look (the findings), if anything.${withRun ? ' Add one line on the pipeline it came from and its steps.' : ''} Then invite their questions. Don't propose fixes yet.`;
  }

  public message(input: {
    /** The subject's facts (the PR's or the step's); its digest goes in on a session's first turn. */
    readonly digest: SubjectDigest | undefined;
    readonly first: boolean;
    readonly text: string;
    readonly context: BuddyContext | undefined;
    readonly notes: readonly string[];
    readonly fixes: readonly ReviewFix[];
    readonly done: boolean;
    /** The user's dyffle comments as text, '' for none. */
    readonly comments?: string;
    /** They differ from what the agent last read (or it never did): send them. */
    readonly commentsChanged?: boolean;
    /** The run's pipeline: its digest goes in with the PR's on a session's first turn. */
    readonly run?: RunPipeline;
    /**
     * The review base differs from the one the last prompt described (`switched`: say so, with the PR
     * against the new base), or the session doesn't know which one it last described, after a
     * restart (`restated`: name it, with the PR against it, since the resumed session may have seen
     * the other base's diff).
     */
    readonly baseNote?: 'switched' | 'restated';
  }): string {
    const lines: string[] = [];
    const comments = input.comments ?? '';
    if (input.first && input.digest !== undefined) {
      lines.push(input.digest.subject(), '');
    }
    if (input.first && input.run !== undefined) {
      lines.push(input.digest !== undefined ? input.digest.pipeline(input.run) : this.pipelineDigest(input.run, undefined), '');
    }
    const base = input.digest?.base();
    if (!input.first && input.digest !== undefined && base !== undefined && input.baseNote !== undefined) {
      lines.push(...input.baseNote === 'switched' ? this.baseSwitch(input.digest) : this.baseRestated(input.digest), '');
    }
    if (input.notes.length > 0) {
      lines.push('## Since your last answer', ...input.notes.map(note => `- ${note}`), '');
    }
    if (input.commentsChanged === true) {
      lines.push(...comments !== ''
        ? ['## Their review comments (changed since you last read them)', comments, '']
        : ['## Their review comments', '- None now: they removed the ones you read before.', '']);
    }
    lines.push('## The message is about', ...input.digest?.about(input.context, comments) ?? this.context(undefined, input.context, comments), '');
    lines.push(...this.fixList(input.fixes, input.done), '');
    lines.push('## Their message', input.text.trim());
    return lines.join('\n');
  }

  /** The note for a switched review base: now comparing vs …, and the subject against the new base. Nothing for a subject without a base. */
  /** After a restart: which base the PR is shown against, with its digest, in case the session last saw the other one. */
  public baseRestated(digest: SubjectDigest): string[] {
    const base = digest.base();
    if (base === undefined) {
      return [];
    }
    return [
      `## The comparison: ${this.baseWords(base)}`,
      'The review server restarted. If what you saw before was against another base, this replaces it. The PR against this base (show_diff answers against it too):',
      '',
      digest.subject(),
    ];
  }

  public baseSwitch(digest: SubjectDigest): string[] {
    const base = digest.base();
    if (base === undefined) {
      return [];
    }
    return [
      `## They switched the comparison: now comparing ${this.baseWords(base)}`,
      'What you said before was about the other base. The PR against this base (show_diff now answers against it too):',
      '',
      digest.subject(),
    ];
  }

  /** A resolved base in words: its label, and why it fell back when it did. */
  public baseWords(base: ResolvedReviewBase): string {
    if (base.fallback === undefined) {
      return base.label;
    }
    if (base.fallback === 'parent-conflict') {
      return `${base.label}, against the parent's plain slice tip: its change couldn't be replayed onto this run's previous slice, so this diff also holds the earlier slices' changes`;
    }
    const why = base.fallback === 'parent-gone' ? "the parent run's commit is gone" : base.fallback === 'new-slice' ? 'this slice is new in this run' : 'this repo is new in this run';
    return `${base.label} (the parent run was asked for, but ${why})`;
  }

  /** What a fresh session gets when the old one can't be resumed. */
  public recap(digest: SubjectDigest | undefined, entries: readonly BuddyEntry[], run?: RunPipeline): string {
    const lines = ['Your earlier session of this review was lost. Here is what you need to carry on.', ''];
    if (digest !== undefined) {
      lines.push(digest.subject(), '');
    }
    if (run !== undefined) {
      lines.push(digest !== undefined ? digest.pipeline(run) : this.pipelineDigest(run, undefined), '');
    }
    const recent = entries.slice(-MAX_RECAP_ENTRIES);
    if (recent.length > 0) {
      lines.push('## The conversation so far');
      for (const entry of recent) {
        lines.push(recapLine(entry));
      }
    }
    return lines.join('\n');
  }

  /** The PR in brief: summary, steps, files with their symbols and findings. */
  public digest(review: PrReview): string {
    const s = review.summary;
    const lines = [
      `## The PR: repo ${s.repo}${s.slice !== undefined ? `, slice ${s.slice.index} "${s.slice.title ?? s.slice.id}" of a stack` : ''}, run ${review.runId}`,
      `${s.base} (${short(s.baseSha)}) → ${s.headBranch} (${short(s.headSha)}): ${s.commits} commits, ${s.files} files, +${s.additions} −${s.deletions}.${s.partial ? ' The run is still going: this is what is committed so far.' : ''}`,
      `Compared ${this.baseWords(s.resolvedBase)}.`,
      `dyffle checks: ${s.checks.status}${s.checks.message !== undefined ? ` (${s.checks.message})` : ''}.`,
      '',
      '### Steps that made it',
      ...review.steps.map(step => `- ${step.label}${step.sliceTitle !== undefined ? ` "${step.sliceTitle}"` : ''}: ${step.commits.length} commit(s)`),
      '',
      '### Files',
    ];
    for (const file of review.files.slice(0, MAX_FILES)) {
      lines.push(`- ${file.path} (${file.status}${file.oldPath !== undefined ? ` from ${file.oldPath}` : ''}, +${file.additions} −${file.deletions})${this.steps(review, file.steps)}`);
      for (const symbol of file.symbols) {
        lines.push(`  - ${symbol.name} (${symbol.kind}, ${symbol.status}, lines ${symbol.range[0]}–${symbol.range[1]})${this.steps(review, symbol.steps)}`);
        for (const finding of symbol.findings) {
          if (finding.severity !== 'ok') {
            lines.push(`    - ${findingText(finding)}`);
          }
        }
      }
    }
    if (review.files.length > MAX_FILES) {
      lines.push(`- … and ${review.files.length - MAX_FILES} more files`);
    }
    if (review.findings.length > 0) {
      lines.push('', '### Repo findings', ...review.findings.map(f => `- ${repoFindingText(f)}`));
    }
    return lines.join('\n');
  }

  /**
   * The run's pipeline in brief: where its snapshot is, the run's inputs, and each step in order
   * with its kind, prompt or command, context, outputs, status and its commits in this PR.
   */
  public pipelineDigest(run: RunPipeline, review: PrReview | undefined): string {
    const p = run.pipeline;
    const lines = [
      `## The pipeline: ${p.name}${p.description !== undefined ? ` (${oneLine(p.description, MAX_PROMPT_CHARS)})` : ''}`,
      `The run (${run.status}) used the snapshot in ${run.snapshotDir}: its YAML is ${run.pipelineFile}, and every file it references is there at its path as written (read them with Read).`,
      '',
      '### Inputs of the run',
      ...run.inputs.length === 0 ? ['- None besides the repos.'] : run.inputs.map(input => input.type === 'text'
        ? `- ${input.name} (text): ${oneLine(input.value ?? '', MAX_TEXT_INPUT_CHARS)}`
        : `- ${input.name} (file${input.source !== undefined ? ` from ${input.source}` : ''}): ${input.path ?? ''}`),
      ...Object.values(p.inputs).filter(spec => spec.type === 'git').map(spec => `- ${spec.name} (repo, base ${spec.base})`),
      '',
      '### Steps in order',
    ];
    p.steps.forEach((step, index) => {
      if (step.kind === 'stack') {
        lines.push(`${index + 1}. ${step.id} (stack over the slices of ${step.foreach.slices.step}.${step.foreach.slices.output})${this.stepFacts(run, review, step.id)}`);
        for (const sub of step.steps) {
          lines.push(...this.runnable(run, review, sub, `${step.id}/*/${sub.id}`, '   - '));
        }
      } else {
        lines.push(...this.runnable(run, review, step, step.id, `${index + 1}. `));
      }
    });
    lines.push('', 'Each step\'s transcript: step_transcript with its address (`build:02/implement`). Its outputs: the paths above.');
    return lines.join('\n');
  }

  /** One agent or command step: a line of facts, then its prompt or command, context and outputs. */
  private runnable(run: RunPipeline, review: PrReview | undefined, step: RunnableStep, pattern: string, bullet: string): string[] {
    const pad = ' '.repeat(bullet.length);
    const lines = [`${bullet}${step.id} (${step.kind})${this.stepFacts(run, review, pattern)}`];
    if (step.kind === 'agent') {
      if (step.instructions !== undefined) {
        lines.push(`${pad}instructions: ${step.instructions}`);
      }
      lines.push(`${pad}prompt: ${oneLine(step.prompt, MAX_PROMPT_CHARS)}`);
      if (step.context.length > 0) {
        lines.push(`${pad}context: ${step.context.map(contextText).join('; ')}`);
      }
    } else {
      lines.push(`${pad}run (in ${step.cwd}): ${oneLine(step.run, MAX_PROMPT_CHARS)}`);
    }
    if (step.outputs.length > 0) {
      lines.push(`${pad}outputs: ${step.outputs.map(o => `${o.name}${o.type !== undefined ? ` (${o.type})` : ''}`).join(', ')}`);
      for (const node of nodesOf(run.nodes, pattern)) {
        const paths = Object.entries(node.outputs);
        if (paths.length > 0) {
          lines.push(`${pad}  ${node.path}: ${paths.map(([name, path]) => `${name} → ${path}`).join(', ')}`);
        }
      }
    }
    return lines;
  }

  /** `: succeeded, 2 commits in this PR`, from the nodes matching a step (a sub-step's across slices). */
  private stepFacts(run: RunPipeline, review: PrReview | undefined, pattern: string): string {
    const nodes = nodesOf(run.nodes, pattern);
    const statuses = new Map<string, number>();
    for (const node of nodes) {
      statuses.set(node.status, (statuses.get(node.status) ?? 0) + 1);
    }
    const status = nodes.length === 0
      ? 'not run'
      : nodes.length === 1 ? nodes[0]?.status ?? '' : [...statuses].map(([s, n]) => `${n} ${s}`).join(', ');
    const commits = (review?.steps ?? []).filter(step => matchesPattern(step.path, pattern)).reduce((sum, step) => sum + step.commits.length, 0);
    return `: ${status}${review !== undefined ? `, ${commits} commit(s) in this PR` : ''}`;
  }

  /** The done entry's summary when the user finishes the review with the button. */
  public finishSummary(fixes: readonly ReviewFix[]): string {
    if (fixes.length === 0) {
      return 'Review finished: no fixes.';
    }
    const must = fixes.filter(f => f.priority === 'must').length;
    const count = fixes.length === 1 ? '1 fix' : `${fixes.length} fixes`;
    return `Review finished with ${count}${must > 0 ? ` (${must} must)` : ''}.`;
  }

  /** One file's diff, hunk by hunk with the steps that made it. */
  public diff(review: PrReview | undefined, path: string): string {
    const file = review?.files.find(f => f.path === path || f.oldPath === path);
    if (review === undefined || file === undefined) {
      return `${path} is not changed in this PR.`;
    }
    if (file.binary) {
      return `${path} is a binary file.`;
    }
    const lines = [`diff of ${file.path} (${file.status})`];
    for (const hunk of file.hunks) {
      lines.push(`${hunk.header}${this.steps(review, hunk.steps)}`, ...hunkLines(hunk));
    }
    return lines.join('\n');
  }

  /** What a PR's message is about: one of their comments, a file, a symbol or a finding. */
  public context(review: PrReview | undefined, context: BuddyContext | undefined, comments: string): string[] {
    if (context === undefined || (context.file === undefined && context.finding === undefined && context.comment === undefined)) {
      return ['- Nothing in particular: the PR as a whole.'];
    }
    const lines: string[] = [];
    if (context.comment !== undefined) {
      const line = commentLine(comments, context.comment);
      lines.push(line !== undefined ? `- Their comment ${line}` : `- Their comment [${context.comment}], which is no longer in their review.`);
    }
    const file = review?.files.find(f => f.path === context.file);
    const symbol = file?.symbols.find(s => s.id === context.symbol);
    if (context.file !== undefined) {
      lines.push(`- File: ${context.file}${file !== undefined && review !== undefined && symbol === undefined ? this.steps(review, file.steps) : ''}`);
    }
    if (symbol !== undefined && review !== undefined) {
      lines.push(`- Symbol: ${symbol.name} (${symbol.kind}, ${symbol.status}, lines ${symbol.range[0]}–${symbol.range[1]})${this.steps(review, symbol.steps)}`);
    } else if (context.symbol !== undefined) {
      lines.push(`- Symbol: ${context.symbol}`);
    }
    if (context.finding !== undefined) {
      lines.push(`- The finding they ask about: ${context.finding}`);
    }
    return lines;
  }

  private fixList(fixes: readonly ReviewFix[], done: boolean): string[] {
    const head = `## The fix list (${fixes.length})${done ? ': you finished the review before; this message reopens it' : ''}`;
    if (fixes.length === 0) {
      return [head, '- Empty so far.'];
    }
    return [head, ...fixes.map((fix, index) => `${index + 1}. [${fix.priority}] ${where(fix)}: ${fix.problem} → ${fix.fix}`)];
  }

  private steps(review: PrReview, paths: readonly string[]): string {
    if (paths.length === 0) {
      return '';
    }
    return `, made by ${paths.map(path => review.steps.find(step => step.path === path)?.label ?? path).join(', ')}`;
  }
}

/** A comment's line in the comments text (`[c1] app.ts line 3: …`), found by its id. */
function commentLine(comments: string, id: string): string | undefined {
  const prefix = `- [${id}] `;
  const line = comments.split('\n').find(l => l.startsWith(prefix));
  return line?.slice(2);
}

function recapLine(entry: BuddyEntry): string {
  switch (entry.kind) {
    case 'user':
      return `- User: ${entry.text}`;
    case 'buddy':
      return `- You: ${entry.text}`;
    case 'proposal':
      return `- You proposed ${entry.id} (${entry.state}): ${where(entry.draft)}: ${entry.draft.problem} → ${entry.draft.fix}`;
    case 'note':
      return `- (${entry.text})`;
    case 'done':
      return `- You finished the review: ${entry.summary}`;
  }
}

export function findingText(finding: ReviewFinding): string {
  switch (finding.kind) {
    case 'broken-reference':
      return `broken reference: still called by ${finding.callers.map(refText).join(', ')}${finding.maybeRenamedTo !== undefined ? ` (maybe renamed to ${finding.maybeRenamedTo})` : ''}`;
    case 'signature':
      return `signature changed${finding.before !== undefined && finding.after !== undefined ? ` from \`${finding.before}\` to \`${finding.after}\`` : ''}; callers outside the run: ${finding.callersOutside.map(refText).join(', ') || 'none'}`;
    case 'route':
      return `affects route ${finding.route}`;
    case 'tests':
      return `tested by ${finding.testFiles.join(', ')}`;
    case 'untested':
      return 'no test reaches it';
  }
}

export function repoFindingText(finding: ReviewRepoFinding): string {
  switch (finding.kind) {
    case 'module-dependency':
      return `new module dependency ${finding.from} → ${finding.to} (${finding.via})`;
    case 'module-cycle':
      return `new module cycle: ${finding.modules.join(' → ')}`;
    case 'file-cycle':
      return `new file cycle: ${finding.files.join(' → ')}`;
  }
}

function refText(ref: { readonly name: string; readonly file: string; readonly line?: number }): string {
  return `${ref.name} (${ref.file}${ref.line !== undefined ? `:${ref.line}` : ''})`;
}

function hunkLines(hunk: ReviewHunk): string[] {
  return hunk.lines.map(line => `${line.t}${line.text}`);
}

/** The nodes of a step: `build` (that node), or `build/<any slice>/implement` (each slice's). */
function nodesOf(nodes: readonly StepRun[], pattern: string): StepRun[] {
  return nodes.filter(node => matchesPattern(node.path, pattern));
}

function matchesPattern(path: string, pattern: string): boolean {
  const [step, , sub] = pattern.split('/');
  if (sub === undefined) {
    return path === pattern;
  }
  const parts = path.split('/');
  return parts.length === 3 && parts[0] === step && parts[2] === sub;
}

function contextText(source: ContextSource): string {
  switch (source.source) {
    case 'input':
      return `input ${source.input}`;
    case 'step':
      return `step ${source.step}${source.output !== undefined ? ` output ${source.output}` : ''}`;
    case 'file':
      return `file ${source.file}`;
    case 'repo':
      return `repo ${source.repo} ${source.paths.join(', ')}`;
    case 'slice':
      return `${source.slice} slice${source.output !== undefined ? ` output ${source.output}` : ''}`;
    case 'slices':
      return 'all slices';
  }
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * The facts of one review subject as the prompts say them (Strategy: a PR's or a step's). The
 * subject source builds it each turn; BuddyPrompts frames it the same way for every kind.
 */
export interface SubjectDigest {
  /** The subject in brief: the PR's summary, steps, files and findings, or the step's prompt, context and outputs. */
  subject(): string;
  /** The run's pipeline as this subject sees it. */
  pipeline(run: RunPipeline): string;
  /** What the greeting asks of the agent. */
  greetingAsk(withRun: boolean): string;
  /** What a message is about, from its context and the user's comments. */
  about(context: BuddyContext | undefined, comments: string): string[];
  /** show_diff's answer for a file. */
  diff(file: string): string;
  /** The review base it was read against; undefined for a subject without one (a step). */
  base(): ResolvedReviewBase | undefined;
}

/** A PR's facts: its review as dyffle indexed it. */
export class PrDigest implements SubjectDigest {
  constructor(private readonly review: PrReview, private readonly prompts = new BuddyPrompts()) {}

  public subject(): string {
    return this.prompts.digest(this.review);
  }

  public pipeline(run: RunPipeline): string {
    return this.prompts.pipelineDigest(run, this.review);
  }

  public greetingAsk(withRun: boolean): string {
    return this.prompts.prGreetingAsk(withRun);
  }

  public about(context: BuddyContext | undefined, comments: string): string[] {
    return this.prompts.context(this.review, context, comments);
  }

  public diff(file: string): string {
    return this.prompts.diff(this.review, file);
  }

  public base(): ResolvedReviewBase {
    return this.review.summary.resolvedBase;
  }
}

/** One output of a reviewed step, with its text when it exists. */
export interface StepDigestOutput {
  readonly name: string;
  readonly type: StepProvenance['outputs'][number]['type'];
  readonly text?: string;
  readonly readers: StepProvenance['outputs'][number]['readers'];
}

/** The longest output text a step digest carries, per output, and the longest prompt. */
const MAX_OUTPUT_CHARS = 20_000;
const MAX_STEP_PROMPT_CHARS = 4_000;

/** A step's facts: how its outputs were made (step-provenance), the outputs in full and who reads them. */
export class StepDigest implements SubjectDigest {
  constructor(
    private readonly step: StepProvenance,
    private readonly outputs: readonly StepDigestOutput[],
    private readonly prompts = new BuddyPrompts(),
  ) {}

  public subject(): string {
    const s = this.step;
    const lines = [`## The step: ${s.label} (${s.kind}, ${s.status}), run ${s.runId}`];
    const facts = [
      ...s.model !== undefined ? [`model ${s.model}`] : [],
      ...s.tools !== undefined ? [`tools ${s.tools.join(', ')}`] : [],
      ...s.turns !== undefined ? [`${s.turns} turn(s)`] : [],
      ...s.costUsd !== undefined ? [`$${s.costUsd.toFixed(2)}`] : [],
      ...s.reusedFrom !== undefined ? [`reused from run ${s.reusedFrom}`] : [],
    ];
    if (facts.length > 0) {
      lines.push(`- ${facts.join(', ')}`);
    }
    if (s.command !== undefined) {
      lines.push(`- Command: ${s.command}`);
    }
    if (s.instructions !== undefined) {
      lines.push(`- Instructions: ${s.instructions.path}`);
    }
    if (s.context.length > 0) {
      lines.push('- Context:', ...s.context.map(file => `  - ${file.label}: ${file.path}`));
    }
    if (s.prompt !== undefined) {
      lines.push('', '### The prompt as written in the pipeline ({{…}} not filled in)', clip(s.prompt, MAX_STEP_PROMPT_CHARS));
    }
    lines.push('', '### Its outputs');
    if (this.outputs.length === 0) {
      lines.push('- None.');
    }
    for (const output of this.outputs) {
      const readers = output.readers.map(r => `${r.label} (${r.how}${r.prs.length > 0 ? `, made changes in ${r.prs.join(', ')}` : ''})`);
      lines.push('', `#### ${output.name} (${output.type})${readers.length > 0 ? `, read by ${readers.join('; ')}` : ', read by no later step'}`);
      lines.push(output.text === undefined ? '- Missing: the step did not write it.' : clip(output.text, MAX_OUTPUT_CHARS));
    }
    return lines.join('\n');
  }

  public pipeline(run: RunPipeline): string {
    return this.prompts.pipelineDigest(run, undefined);
  }

  public greetingAsk(withRun: boolean): string {
    return `The user just opened the review of this step's outputs. Greet them in two or three sentences: what the step was asked to do, what its outputs say, and which later steps read them.${withRun ? ' Add one line on where it sits in the pipeline.' : ''} Then invite their questions. Don't propose fixes yet.`;
  }

  public about(context: BuddyContext | undefined, comments: string): string[] {
    if (context === undefined || (context.output === undefined && context.finding === undefined && context.comment === undefined)) {
      return ['- Nothing in particular: the step as a whole.'];
    }
    const lines: string[] = [];
    if (context.comment !== undefined) {
      const line = commentLine(comments, context.comment);
      lines.push(line !== undefined ? `- Their comment ${line}` : `- Their output comment [${context.comment}]: see their comments.`);
    }
    if (context.output !== undefined) {
      lines.push(`- Output: ${context.output}${context.line !== undefined ? `, line ${context.line}` : ''}`);
    }
    if (context.finding !== undefined) {
      lines.push(`- The finding they ask about: ${context.finding}`);
    }
    return lines;
  }

  public diff(file: string): string {
    return `${file}: a step's review has no diff. Read the step's outputs instead: they are in your working directory.`;
  }

  /** A step has no review base. */
  public base(): undefined {
    return undefined;
  }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (${text.length - max} more characters)`;
}

/** The system prompt of a step's buddy: the same buddy, reviewing what one step produced. */
export const STEP_BUDDY_SYSTEM_PROMPT = `You are the Review Buddy in Limnos. Limnos runs pipelines of agent steps; the user is now reviewing what one step of a run produced: its outputs (a plan, a slice list, a summary, …), before or instead of the code they led to. You answer their questions about those outputs, help them work out what is really wrong, and keep a list of the fixes you agree on.

# Your tools
- Read, Grep and Glob work read only on the step's output folder (your working directory), the run's pipeline snapshot, its inputs and every step's outputs.
- step_transcript gives one step's transcript (trimmed to its end): what its agent did and said.
- propose_fix, propose_pipeline_fix, log_fix and finish_review keep the fix list.

# What you look at
- The digest gives the step's prompt as the pipeline writes it (its \`{{…}}\` not filled in), its instructions and context, its outputs in full and the later steps that read each output (and the PRs those made). Say how a problem in an output carried into those steps.
- A fix of an output names the output and, when it helps, a line of it (propose_fix with \`output\` and \`line\`). When the cause is how the step is told to work, and the user agrees, propose a pipeline fix of its prompt, instructions or context instead.
- A pipeline fix is checked against the snapshot and changes nothing now; once one is logged the rerun can only be a Reforge with the suggested pipeline.

# How you answer
- Each message says what it is about: the step as a whole, an output, a line of it or one of their comments. "This" means that.
- Look rather than guess, be direct and keep it short: a few sentences of plain prose that reads well aloud.
- The user answers a card with Log fix or No change. Call log_fix only when they agree in words. You never change files, and you never offer or start a rerun.

# When the user is done
Words like "done" or "that's it" end the review: ask once about a pending proposal, then call finish_review with one or two sentences of summary.`;
