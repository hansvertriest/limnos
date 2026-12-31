import { useEffect, useState } from 'preact/hooks';
import type { RunStatus, RunSummary } from '../../../contract/ui-api-contract';
import { plural } from '../../presentation/review-presentation';
import { router, runsList } from '../../services';
import { Skeleton } from '../glyph';
import { ColdForge, GroupHead } from './forge';
import { PhoneScreen } from './phone-screen';
import { RunCard } from './run-card';
import { Sheet } from './sheet';

type Filter = Exclude<RunStatus, 'succeeded'> | 'all';

const FILTERS: readonly { readonly id: Filter; readonly label: string }[] = [
  { id: 'all', label: 'All' }, { id: 'running', label: 'Running' }, { id: 'paused', label: 'Paused' }, { id: 'failed', label: 'Cracked' },
];

/** Runs on a phone: every run, newest first within running, paused and ended. The status chip is the screen's own; the pipeline is in the URL. */
export function PhoneRuns({ pipeline }: { readonly pipeline?: string | undefined }) {
  useEffect(() => runsList.watchLive(), []);
  const runs = runsList.runs.value;
  const [filter, setFilter] = useState<Filter>('all');
  const [picking, setPicking] = useState(false);
  const ofPipeline = runs?.filter(run => pipeline === undefined || run.pipeline === pipeline) ?? [];
  const of = (status: Filter): readonly RunSummary[] => status === 'all' ? ofPipeline : ofPipeline.filter(run => run.status === status);
  const shown = of(filter);
  const open = shown.filter(run => run.status === 'running' || run.status === 'paused');
  const ended = shown.filter(run => run.status === 'failed' || run.status === 'succeeded');
  const cards = (list: readonly RunSummary[]) => list.map(run => <RunCard key={run.id} run={run} />);
  return (
    <PhoneScreen
      title="Runs"
      right={runs !== null && runs.length > 0 && <span class="p-count">{pipeline === undefined ? plural(runs.length, 'run') : `${ofPipeline.length} of ${plural(runs.length, 'run')}`}</span>}
      sheet={picking && <PipelineSheet names={[...new Set(runs?.map(run => run.pipeline))].sort()} current={pipeline} onClose={() => setPicking(false)} />}
    >
      {runs === null && <Skeleton lines={8} />}
      {runs?.length === 0 && <ColdForge />}
      {runs !== null && runs.length > 0 && (
        <>
          <div class="p-chips" role="group" aria-label="Filter the runs">
            {FILTERS.map(({ id, label }) => (
              <button key={id} type="button" class={`p-chip${filter === id ? ' on' : ''}`} aria-pressed={filter === id} onClick={() => setFilter(id)}>
                {label}{id !== 'all' && of(id).length > 0 && ` ${of(id).length}`}
              </button>
            ))}
            <button type="button" class={`p-chip${pipeline === undefined ? '' : ' on'}`} aria-haspopup="dialog" onClick={() => setPicking(true)}>{pipeline ?? 'All pipelines'} ▾</button>
          </div>
          {cards(open.filter(run => run.status === 'running'))}
          {cards(open.filter(run => run.status === 'paused'))}
          {open.length > 0 && ended.length > 0 && <GroupHead tone="ft" title="Ended" />}
          {cards(ended)}
          {shown.length === 0 && <p class="p-none">No {filter === 'all' ? '' : `${FILTERS.find(f => f.id === filter)?.label.toLowerCase()} `}runs{pipeline !== undefined && <> of <span class="mono">{pipeline}</span></>}.</p>}
        </>
      )}
    </PhoneScreen>
  );
}

function PipelineSheet({ names, current, onClose }: { readonly names: readonly string[]; readonly current: string | undefined; readonly onClose: () => void }) {
  const row = (name: string | undefined) => (
    <a key={name ?? ''} class="p-row" href={router.href({ screen: 'runs', ...name !== undefined ? { pipeline: name } : {} })} aria-current={name === current ? 'true' : undefined} onClick={onClose}>
      <span class={`p-m${name === undefined ? '' : ' mono'}`}>{name ?? 'All pipelines'}</span>
      {name === current && <span class="p-ok" aria-hidden="true">✓</span>}
    </a>
  );
  return <Sheet title="Pipeline" flush onClose={onClose}>{row(undefined)}{names.map(row)}</Sheet>;
}
