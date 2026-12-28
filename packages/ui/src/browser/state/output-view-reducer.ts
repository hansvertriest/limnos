/**
 * The pure half of output-view-store: one reducer from what the picker shows, the loads and the
 * user's clicks to output-view-state. No I/O.
 * @mechanic output-view-store
 */
import type { NodeOutput, StepProvenance } from '../../contract/ui-api-contract';
import { LOADING_WORDS, loadErrorWords, outputPlan } from '../presentation/output-presentation';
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
  | { readonly type: 'failed'; readonly message: string };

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
        return { ...state, status: 'ready', words: null, content: action.content, plan: outputPlan(action.content.type, action.content.text), error: null };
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
      case 'failed':
        return { ...state, error: action.message };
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
    error: null,
  };
  if (action.availability.kind !== 'ready') {
    return { ...base, status: action.availability.kind, words: { title: action.availability.title, text: action.availability.text }, content: null, plan: null };
  }
  return action.content === null
    ? { ...base, status: 'loading', words: LOADING_WORDS, content: null, plan: null }
    : { ...base, status: 'ready', words: null, content: action.content, plan: outputPlan(action.content.type, action.content.text) };
}
