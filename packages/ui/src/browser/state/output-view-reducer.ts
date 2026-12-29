/**
 * The pure half of output-view-store: one reducer from what the picker shows, the loads and the
 * user's clicks to output-view-state. No I/O.
 * @mechanic output-view-store
 */
import type { NodeOutput, OutputLineComment, OutputReview, StepProvenance } from '../../contract/ui-api-contract';
import { commentableLines, LOADING_WORDS, loadErrorWords, outputPlan, takesComments, tooLargeAvailability } from '../presentation/output-presentation';
import type { OutputAvailability } from '../presentation/output-presentation';
import type { OutputTab, OutputViewState } from './output-view-state';

export type OutputViewAction =
  /** The picker shows an output (`content`: already read, from the cache). */
  | {
    readonly type: 'open';
    readonly runId: string;
    readonly path: string;
    readonly label: string;
    readonly output: string | null;
    readonly availability: OutputAvailability;
    readonly viewed: boolean;
    readonly content: NodeOutput | null;
  }
  | { readonly type: 'loaded'; readonly content: NodeOutput }
  | { readonly type: 'load-failed'; readonly message: string }
  | { readonly type: 'provenance'; readonly provenance: StepProvenance }
  | { readonly type: 'provenance-failed'; readonly message: string }
  | { readonly type: 'tab'; readonly tab: OutputTab }
  /** The viewed mark as set (by this tab, or by the picker's list). */
  | { readonly type: 'viewed'; readonly viewed: boolean }
  /** The node's output review as the server has it now (a load, a save, or the step buddy stream's `comments` frame). */
  | { readonly type: 'review'; readonly review: OutputReview }
  /** Starts writing a comment on a source line; null cancels it. */
  | { readonly type: 'comment-line'; readonly line: number | null }
  | { readonly type: 'failed'; readonly message: string }
  | { readonly type: 'dismiss' };

/** Folds output-view actions into output-view-state (a Reducer: state in, new state out). */
export class OutputViewReducer {
  public reduce(state: OutputViewState | null, action: OutputViewAction): OutputViewState | null {
    if (action.type === 'open') {
      return opened(state, action);
    }
    if (state === null) {
      return null;
    }
    switch (action.type) {
      case 'loaded':
        return { ...state, ...shown(action.content), error: null };
      case 'load-failed':
        return { ...state, status: 'error', words: loadErrorWords(action.message), content: null, plan: null };
      case 'provenance':
        return { ...state, provenance: action.provenance, provenanceError: null };
      case 'provenance-failed':
        return { ...state, provenanceError: action.message };
      case 'tab':
        return { ...state, tab: action.tab };
      case 'viewed':
        return { ...state, viewed: action.viewed };
      case 'review':
        return action.review.path !== state.path ? state : {
          ...state,
          comments: action.review.comments,
          overall: action.review.overall,
          viewed: state.output !== null && action.review.viewed.includes(state.output),
          reviewLoaded: true,
        };
      case 'comment-line':
        return { ...state, commentLine: action.line === null || canComment(state, action.line) ? action.line : state.commentLine };
      case 'failed':
        return { ...state, error: action.message };
      case 'dismiss':
        return { ...state, error: null };
    }
  }
}

function opened(state: OutputViewState | null, action: Extract<OutputViewAction, { type: 'open' }>): OutputViewState {
  // Another output of the same node keeps its tab and its provenance.
  const sameNode = state !== null && state.runId === action.runId && state.path === action.path;
  const base = {
    runId: action.runId, path: action.path, label: action.label, output: action.output, viewed: action.viewed,
    tab: sameNode ? state.tab : 'output' as const,
    provenance: sameNode ? state.provenance : null,
    provenanceError: sameNode ? state.provenanceError : null,
    // The review is the node's: another output of it keeps its comments.
    comments: sameNode ? state.comments : [],
    overall: sameNode ? state.overall : '',
    reviewLoaded: sameNode ? state.reviewLoaded : false,
    commentLine: null,
    error: null,
  };
  if (action.availability.kind !== 'ready') {
    return { ...base, status: action.availability.kind, words: { title: action.availability.title, text: action.availability.text }, content: null, plan: null };
  }
  return action.content === null
    ? { ...base, status: 'loading', words: LOADING_WORDS, content: null, plan: null }
    : { ...base, ...shown(action.content) };
}

/** An output as read: ready with its plan, or too large to show (no text, so no plan). */
function shown(content: NodeOutput): Pick<OutputViewState, 'status' | 'words' | 'content' | 'plan'> {
  if (content.tooLarge !== undefined) {
    const words = tooLargeAvailability(content.tooLarge);
    return { status: words.kind, words: { title: words.title, text: words.text }, content, plan: null };
  }
  return { status: 'ready', words: null, content, plan: outputPlan(content.type, content.text) };
}

/** Whether the output shown takes a comment on that line: an md or summary output, on a gutter anchor. */
export function canComment(state: OutputViewState, line: number): boolean {
  return takesOutputComments(state) && state.plan !== null && commentableLines(state.plan).includes(line);
}

/** The output shown is ready and of a type that takes line comments (md or summary). */
export function takesOutputComments(state: OutputViewState): boolean {
  return state.status === 'ready' && state.content !== null && takesComments(state.content.type);
}

/** The line comments of the output shown, by source line, in the order they were made. */
export function commentsByLine(state: OutputViewState): ReadonlyMap<number, readonly OutputLineComment[]> {
  const byLine = new Map<number, OutputLineComment[]>();
  for (const comment of state.comments) {
    if (comment.output === state.output) {
      byLine.set(comment.line, [...byLine.get(comment.line) ?? [], comment]);
    }
  }
  return byLine;
}
