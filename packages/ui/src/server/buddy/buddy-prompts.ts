/** @mechanic review-buddy */
import type { BuddyContext, BuddyEntry, PrReview, ReviewFinding, ReviewFix, ReviewHunk, ReviewRepoFinding } from '../../contract/ui-api-contract.js';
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
  /** `comments`: the user's dyffle comments as text ('' for none). */
  public greeting(review: PrReview, comments = '', run?: RunPipeline): string {
    return [
      this.digest(review),
      '',
      ...run !== undefined ? [this.pipelineDigest(run, review), ''] : [],
      ...comments !== '' ? ['## Their comments so far', comments, ''] : [],
      '## Now',
      `The user just opened this review. Greet them in two or three sentences: what this PR does, which steps made it, and what needs a look (the findings), if anything.${run !== undefined ? ' Add one line on the pipeline it came from and its steps.' : ''} Then invite their questions. Don't propose fixes yet.`,
    ].join('\n');
  }

  public message(input: {
    readonly review: PrReview | undefined;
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
  }): string {
    const lines: string[] = [];
    const comments = input.comments ?? '';
    if (input.first && input.review !== undefined) {
      lines.push(this.digest(input.review), '');
    }
    if (input.first && input.run !== undefined) {
      lines.push(this.pipelineDigest(input.run, input.review), '');
    }
    if (input.notes.length > 0) {
      lines.push('## Since your last answer', ...input.notes.map(note => `- ${note}`), '');
    }
    if (input.commentsChanged === true) {
      lines.push(...comments !== ''
        ? ['## Their review comments (changed since you last read them)', comments, '']
        : ['## Their review comments', '- None now: they removed the ones you read before.', '']);
    }
    lines.push('## The message is about', ...this.context(input.review, input.context, comments), '');
    lines.push(...this.fixList(input.fixes, input.done), '');
    lines.push('## Their message', input.text.trim());
    return lines.join('\n');
  }

  /** What a fresh session gets when the old one can't be resumed. */
  public recap(review: PrReview | undefined, entries: readonly BuddyEntry[], run?: RunPipeline): string {
    const lines = ['Your earlier session of this review was lost. Here is what you need to carry on.', ''];
    if (review !== undefined) {
      lines.push(this.digest(review), '');
    }
    if (run !== undefined) {
      lines.push(this.pipelineDigest(run, review), '');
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

  private context(review: PrReview | undefined, context: BuddyContext | undefined, comments: string): string[] {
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
