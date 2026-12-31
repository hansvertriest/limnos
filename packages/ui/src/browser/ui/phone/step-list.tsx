import type { Slice } from '../../../contract/ui-api-contract';
import { formatDuration } from '../../presentation/node-presentation';
import { plural } from '../../presentation/review-presentation';
import { progressText, stepList } from '../../presentation/run-companion';
import type { ListRow, ReusedRow, SliceRow, StackRow, StepRow } from '../../presentation/run-companion';
import { router } from '../../services';
import type { RunViewState } from '../../state/run-view-state';
import { now } from '../clock';
import { Glyph } from '../glyph';
import { pipelineOf, sliceFor, useRunPipeline, useSlices } from '../run-data';
import type { Resource } from '../use-resource';
import type { Folds } from './folds';
import { Chevron } from './run-card';

/** A run's steps: a tap on a slice unfolds it, a tap on a step opens it. A stack only heads its slices. */
export function StepList({ state, folds }: { readonly state: RunViewState; readonly folds: Folds }) {
  const rows = stepList(state.run, state.nodes);
  return (
    <>
      <div class="p-gh p-ft"><h2>Steps</h2><span class="p-r">{progressText(state.run, state.nodes)}</span></div>
      {rows.length === 0 && <p class="p-none">This run has no steps yet.</p>}
      {rows.map(row => {
        switch (row.kind) {
          case 'step':
          case 'reused':
            return <Steps key={keyOf(row)} rows={[row]} state={state} folds={folds} />;
          case 'stack':
            return <Stack key={keyOf(row)} stack={row} state={state} folds={folds} />;
          case 'slice':
            return null;
        }
      })}
    </>
  );
}

function keyOf(row: ListRow): string {
  switch (row.kind) {
    case 'reused':
      return `reused:${row.key}`;
    case 'slice':
      return row.path;
    default:
      return row.node.path;
  }
}

/** A stack's heading with its slices under it. */
export function Stack({ stack, state, folds }: { readonly stack: StackRow; readonly state: RunViewState; readonly folds: Folds }) {
  const slices = useSlices(state, pipelineOf(useRunPipeline(state.run.id)), stack.node.path);
  const rows = stepList(state.run, state.nodes).filter(row => row.kind === 'slice' && row.path.startsWith(`${stack.node.path}/`)) as readonly SliceRow[];
  const about = stack.slices > 0
    ? `stack of ${plural(stack.slices, 'slice')}`
    : stack.display.status === 'skipped' ? 'the run stopped before its slices' : 'its slices appear when the slice list is ready';
  return (
    <>
      <div class="p-gh p-ft"><h3 class="mono">{stack.node.path}</h3><span class="p-r">{about}</span></div>
      {rows.map(row => <SliceItem key={row.path} row={row} title={titleOf(slices, row, state)} state={state} folds={folds} />)}
    </>
  );
}

function titleOf(slices: Resource<readonly Slice[]>, row: SliceRow, state: RunViewState): string | undefined {
  return sliceFor(slices, row.key)?.title ?? state.sliceTitles[row.path];
}

function SliceItem({ row, title, state, folds }: { readonly row: SliceRow; readonly title: string | undefined; readonly state: RunViewState; readonly folds: Folds }) {
  const { open, toggle } = folds(row.path, row.current);
  return (
    <>
      <button type="button" class="p-row" aria-expanded={open} onClick={toggle}>
        <Glyph display={row.display} mark={false} />
        <div class="p-m"><div class="mono">{row.key.replace('-', ' ')}</div>{title !== undefined && <div class="p-sub">{title}</div>}</div>
        <Warned count={row.display.warned} />
        <span class="p-asd">{row.done}/{row.total}</span>
        <Chevron open={open} />
      </button>
      {open && <div class="p-in-slice"><Steps rows={row.steps} state={state} folds={folds} /></div>}
    </>
  );
}

/** Step rows, each a link to its step; reused ones in a row behind one that unfolds them. */
export function Steps({ rows, state, folds }: { readonly rows: readonly (StepRow | ReusedRow)[]; readonly state: RunViewState; readonly folds: Folds }) {
  return (
    <>
      {rows.map(row => {
        if (row.kind === 'step') {
          return <StepItem key={keyOf(row)} row={row} runId={state.run.id} />;
        }
        const { open, toggle } = folds(keyOf(row));
        return (
          <div key={keyOf(row)}>
            <button type="button" class="p-row" aria-expanded={open} onClick={toggle}>
              {row.steps[0] !== undefined && <Glyph display={row.steps[0].display} mark={false} />}
              <span class="p-m">{plural(row.steps.length, 'reused step')}</span><Chevron open={open} />
            </button>
            {open && <div class="p-in-slice">{row.steps.map(step => <StepItem key={keyOf(step)} row={step} runId={state.run.id} />)}</div>}
          </div>
        );
      })}
    </>
  );
}

function StepItem({ row, runId }: { readonly row: StepRow; readonly runId: string }) {
  const { node, display } = row;
  return (
    <a class={`p-row${display.tone === 'P' || display.tone === 'K' ? ' off' : ''}`} href={router.href({ screen: 'run', runId, node: node.path })}>
      <Glyph display={display} mark={false} />
      <span class="p-m mono">{row.name}</span>
      <Warned count={display.warned} />
      <span class="p-asd">{asideOf(row)}</span>
      <Chevron />
    </a>
  );
}

/** What a step's row says at its right: how long it took (so far), or its state. */
function asideOf({ node, display }: StepRow): string {
  if (display.status === 'running' && node.startedAt !== undefined) {
    return formatDuration(now.value - Date.parse(node.startedAt));
  }
  return display.status === 'reused' || node.durationMs === undefined ? display.word : formatDuration(node.durationMs);
}

function Warned({ count }: { readonly count: number }) {
  return count > 0 ? <span class="p-ok p-asd">⚠ {count}</span> : null;
}
