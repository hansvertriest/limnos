import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { TargetedMouseEvent } from 'preact';
import {
  crackTarget, displayNode, formatTokens, pathParts, runName, stepWarningRows, tabsFor,
} from '../../presentation/node-presentation';
import type { Display } from '../../presentation/node-presentation';
import { displayStep, stepFigures, stepList } from '../../presentation/run-companion';
import { router, runView } from '../../services';
import { pointOf } from '../../state/rerun-form';
import type { LiveNode, RunViewState } from '../../state/run-view-state';
import { now } from '../clock';
import { Glyph, Hammer, Skeleton, Ticked } from '../glyph';
import { SliceText, TabBody } from '../node-detail';
import { declaredOutputs, pipelineOf, sliceFor, stepDefinition, useRunPipeline, useSlices } from '../run-data';
import type { Folds } from './folds';
import { PhoneScreen } from './phone-screen';
import { Chevron, RunLabel } from './run-card';
import { Sheet } from './sheet';
import { Stack, Steps } from './step-list';

interface StepProps {
  readonly state: RunViewState;
  /** A step's path, or (from a desktop link) a stack's or a slice's. */
  readonly path: string;
  readonly tab: string | undefined;
  readonly folds: Folds;
}

/** One step of a run, on a screen of its own. A link to a stack or a slice shows the steps in it. */
export function PhoneStep({ state, path, tab, folds }: StepProps) {
  const node = state.nodes.find(candidate => candidate.path === path);
  const rows = stepList(state.run, state.nodes);
  if (node === undefined) {
    return rows.some(row => row.kind === 'slice' && row.path === path)
      ? <SliceScreen key={path} state={state} path={path} folds={folds} />
      : <Frame state={state} path={path} label={path}><div class="p-empty"><b>No such step</b><p>This run has no step <code>{path}</code>.</p><a class="p-b" href={router.href({ screen: 'run', runId: state.run.id })}>To the run</a></div></Frame>;
  }
  const stack = rows.find(row => row.kind === 'stack' && row.node.path === path);
  if (stack?.kind === 'stack') {
    return (
      <Frame key={path} state={state} path={path} label={node.label}>
        <StepHead display={stack.display} figures={[]} error={node.error} />
        <Stack stack={stack} state={state} folds={folds} />
      </Frame>
    );
  }
  return <LeafScreen key={path} state={state} node={node} tab={tab} />;
}

function LeafScreen({ state, node, tab }: { readonly state: RunViewState; readonly node: LiveNode; readonly tab: string | undefined }) {
  const pipeline = pipelineOf(useRunPipeline(state.run.id));
  const tabs = tabsFor(node);
  // A failed step opens at the end of its log, whatever tab a working one opens on.
  const log = crackTarget([node])?.tab;
  const shown = tabs.find(candidate => candidate.id === (tab ?? log))?.id ?? tabs[0]?.id ?? 'out';
  const display = displayStep(state.run, node);
  const open = (id: string): void => router.navigate({ screen: 'run', runId: state.run.id, node: node.path, tab: id }, { replace: true });
  return (
    <Frame state={state} path={node.path} label={node.label} node={node} fromEnd={shown === log}>
      <StepHead display={display} figures={stepFigures(node, now.value)} error={displayNode(node).status === 'cancelled' ? undefined : node.error}>
        {node.tokens !== undefined && <div class="p-mt"><span>{formatTokens(node.tokens)} tokens</span></div>}
        {node.patchedFrom !== undefined && <div class="p-mt"><span><Hammer /> patched on top of <span class="mono">{runName(node.patchedFrom).tag ?? node.patchedFrom}</span></span></div>}
        {stepWarningRows(node).map((message, i) => <p key={i} class="p-warn">⚠ <Ticked text={message} /></p>)}
      </StepHead>
      <div class="tabs" role="group" aria-label="What to show of the step">
        {tabs.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            class={`tab${id === shown ? ' on' : ''}`}
            aria-pressed={id === shown}
            onClick={event => {
              toTopOfTab(event);
              open(id);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div class="p-tabb">
        <TabBody state={state} node={node} tab={shown} outputs={declaredOutputs(stepDefinition(pipeline, node.path))} pipelineLoaded={pipeline !== undefined} onTab={open} errorsFirst={node.status === 'failed'} />
      </div>
    </Frame>
  );
}

/** Another tab starts at its top: a long one was scrolled past its head, where the tabs stick. */
function toTopOfTab(event: TargetedMouseEvent<HTMLElement>): void {
  const tabs = event.currentTarget.parentElement;
  const scroller = tabs?.closest('.p-ct');
  const head = tabs?.previousElementSibling;
  if (scroller !== null && scroller !== undefined && head !== null && head !== undefined) {
    scroller.scrollTop += Math.min(0, head.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top);
  }
}

function SliceScreen({ state, path, folds }: { readonly state: RunViewState; readonly path: string; readonly folds: Folds }) {
  const parts = pathParts(path);
  const key = parts.slice ?? '';
  const slices = useSlices(state, pipelineOf(useRunPipeline(state.run.id)), parts.step);
  const slice = sliceFor(slices, key);
  const row = stepList(state.run, state.nodes).find(candidate => candidate.kind === 'slice' && candidate.path === path);
  if (row?.kind !== 'slice') {
    return null;
  }
  return (
    <Frame state={state} path={path} label={pointOf(path)}>
      <StepHead display={row.display} figures={[`${row.done} of ${row.total} steps`]} />
      <div class="p-pad">
        {slices.kind === 'loading' ? <Skeleton lines={3} /> : slice !== undefined ? <SliceText slice={slice} /> : <p class="mut">{state.sliceTitles[path] ?? 'The slice list is not readable.'}</p>}
      </div>
      <div class="p-gh p-ft"><h2>Steps</h2></div>
      <Steps rows={row.steps} state={state} folds={folds} />
    </Frame>
  );
}

/** The step's screen around its content: its address as the title, and ⋯ with where to rerun it from. */
function Frame({ state, path, label, node, fromEnd = false, children }: {
  readonly state: RunViewState;
  readonly path: string;
  readonly label: string;
  readonly node?: LiveNode;
  readonly fromEnd?: boolean;
  readonly children: ComponentChildren;
}) {
  const [sheet, setSheet] = useState(false);
  const point = pointOf(path);
  const rerun = (mode: 'reforge' | 'patch'): string => router.href({ screen: 'rerun', runId: state.run.id, from: point, mode });
  const elsewhere = [['reused', node?.reusedFrom], ['patched', node?.patchedFrom]] as const;
  return (
    <PhoneScreen
      title={label}
      mono
      subtitle={<RunLabel id={state.run.id} />}
      right={<button type="button" class="p-ib" aria-label="Step actions" aria-haspopup="dialog" onClick={() => setSheet(true)}>⋯</button>}
      fromEnd={fromEnd}
      onRetry={() => runView.reload()}
      sheet={sheet && (
        <Sheet title={<span class="mono">{label}</span>} flush onClose={() => setSheet(false)}>
          <a class="p-row" href={rerun('reforge')}><span class="p-m">Reforge from <span class="mono">{point}</span></span><Chevron /></a>
          <a class="p-row" href={rerun('patch')}><span class="p-m">Patch from <span class="mono">{point}</span></span><Chevron /></a>
          {elsewhere.map(([how, runId]) => runId !== undefined && (
            <a key={how} class="p-row" href={router.href({ screen: 'run', runId, node: path })}>
              <span class="p-m">The step it was {how} from <div class="p-sub"><RunLabel id={runId} /></div></span><Chevron />
            </a>
          ))}
        </Sheet>
      )}
    >
      {children}
    </PhoneScreen>
  );
}

function StepHead({ display, figures, error, children }: { readonly display: Display; readonly figures: readonly string[]; readonly error?: string | undefined; readonly children?: ComponentChildren }) {
  return (
    <div class="p-hd">
      <div class="p-st small"><Glyph display={display} mark={false} /><span class="p-word">{display.word}</span><span class="p-figs">{figures.join(' · ')}</span></div>
      {error !== undefined && <p class="p-err whole">{error}</p>}
      {children}
    </div>
  );
}
