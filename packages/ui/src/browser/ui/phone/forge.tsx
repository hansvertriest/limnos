import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import type { RunStatus, RunSummary } from '../../../contract/ui-api-contract';
import { api, router, runsList } from '../../services';
import { ForgeVolcano, LavaChannel, useVolcano } from '../forge-volcano';
import { Skeleton } from '../glyph';
import { forgeActivity } from '../home-screen';
import { PhoneScreen } from './phone-screen';
import { RunCard } from './run-card';

/** Ended runs per group; the rest are in Runs. Running and paused runs are all shown. */
const PER_GROUP = 5;

/** The Forge on a phone: the volcano, then what burns, what waits for you, what cracked and why, and what is forged. */
export function PhoneForge() {
  useEffect(() => runsList.watchLive(), []);
  const runs = runsList.runs.value;
  const activity = forgeActivity(runs, api.online.value);
  const frame = useVolcano(activity);
  const of = (status: RunStatus): readonly RunSummary[] => runs?.filter(run => run.status === status) ?? [];
  const [running, paused, cracked, forged] = [of('running'), of('paused'), of('failed'), of('succeeded')];
  return (
    <PhoneScreen title="Forge">
      <div class="home p-forge">
        <section class="hero">
          <ForgeVolcano frame={frame} activity={activity} />
          <p class="tagl">The Divine <em>Forge</em></p>
          <div class="tally">
            {runs !== null && runs.length > 0 && (
              <>
                <span><b class="L">{running.length}</b> in the fire</span>
                {paused.length > 0 && <span><b class="L">{paused.length}</b> paused</span>}
                <span><b class="S">{forged.length}</b> forged</span>
                <span><b class="F">{cracked.length}</b> cracked</span>
              </>
            )}
          </div>
          {runs?.length !== 0 && <LavaChannel frame={frame} />}
        </section>
      </div>
      {runs === null && <Skeleton lines={7} />}
      {runs?.length === 0 && <ColdForge />}
      {runs !== null && runs.length > 0 && (
        <>
          <GroupHead tone="em" title="In the fire" count={running.length} />
          {running.length === 0 && <p class="p-none">The fire is banked. Nothing is running.</p>}
          <Cards runs={running} />
          {paused.length > 0 && <GroupHead tone="em" title="Waiting for you" count={paused.length} />}
          <Cards runs={paused} />
          {cracked.length > 0 && <GroupHead tone="fl" title="Cracked" count={cracked.length}>{cracked.length > PER_GROUP && <AllInRuns />}</GroupHead>}
          <Cards runs={cracked.slice(0, PER_GROUP)} />
          {forged.length > 0 && <GroupHead tone="ok" title="Forged" count={forged.length}>{forged.length > PER_GROUP && <AllInRuns />}</GroupHead>}
          <Cards runs={forged.slice(0, PER_GROUP)} />
        </>
      )}
    </PhoneScreen>
  );
}

function Cards({ runs }: { readonly runs: readonly RunSummary[] }) {
  return <>{runs.map(run => <RunCard key={run.id} run={run} />)}</>;
}

function AllInRuns() {
  return <a class="p-lnk" href={router.href({ screen: 'runs' })}>all in Runs ›</a>;
}

/** A group's heading, in its metal: `em` ember, `fl` red, `ok` bronze, `ft` quiet. */
export function GroupHead({ tone, title, count, children }: {
  readonly tone: 'em' | 'fl' | 'ok' | 'ft';
  readonly title: string;
  readonly count?: number;
  readonly children?: ComponentChildren;
}) {
  return (
    <div class="p-gh">
      <h2 class={`p-${tone}`}>{title}</h2>
      {count !== undefined && <span class="p-ft">{count}</span>}
      <span class="p-r">{children}</span>
    </div>
  );
}

/** No runs yet, and how to light the first. */
export function ColdForge() {
  return (
    <div class="p-empty">
      <b>The forge is cold</b>
      <p>No runs yet. Light it by starting a pipeline.</p>
      <a class="p-b go" href={router.href({ screen: 'new' })}>Light the forge</a>
    </div>
  );
}
