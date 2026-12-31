import { useState } from 'preact/hooks';
import type { PrSummary } from '../../../contract/ui-api-contract';
import { baseFallbackNote, baseToggle, checksView, noChangesReason, plural, prChecks, prLine, prTitle } from '../../presentation/review-presentation';
import { buddy, review, router } from '../../services';
import { reviewLink } from '../../state/review-reducer';
import type { ReviewState } from '../../state/review-state';
import { ViewerFrame } from '../review-screen';
import { BuddySheet } from './buddy-sheet';
import { PhoneScreen } from './phone-screen';
import { BaseSwitch, SubjectBar } from './review-parts';
import { Sheet } from './sheet';

type View = 'diff' | 'classic';

/**
 * One PR on a phone: dyffle's own page between two slim bars (r48). The frame stays in the page while
 * sheets open and the list refreshes, since loading it again loses its place and its whole index. The
 * page switches between its Diff view and Classic map without telling us, so ⋯ marks neither as
 * selected, and picking one always loads the frame anew.
 */
export function PrScreen({ state, pr, view }: { readonly state: ReviewState; readonly pr: PrSummary; readonly view: View }) {
  const [sheet, setSheet] = useState<'more' | 'buddy' | null>(null);
  const [reloads, setReloads] = useState(0);
  const shown = { kind: 'pr', pr: pr.id } as const;
  const total = state.list?.prs.filter(other => other.repo === pr.repo).length ?? 1;
  const line = prLine(pr, total);
  const pick = (next: View): void => {
    router.navigate(reviewLink(state, shown, next), { replace: true });
    setReloads(n => n + 1);
    setSheet(null);
  };
  return (
    <PhoneScreen
      title={prTitle(pr)}
      subtitle={<span class={line.hot ? 'p-em' : ''}>{line.text}</span>}
      right={pr.files > 0 && <span class="p-pm" aria-label={`${pr.additions} lines added, ${pr.deletions} removed`}><span class="p-ok">+{pr.additions}</span><span class="p-fl">−{pr.deletions}</span></span>}
      fill
      onRetry={() => review.update()}
      actions={(
        <SubjectBar
          state={state}
          shown={shown}
          what="PR"
          view={view}
          after={<button type="button" class="p-b sq" aria-label="More about this PR" aria-haspopup="dialog" onClick={() => setSheet('more')}>⋯</button>}
          onBuddy={() => setSheet('buddy')}
        />
      )}
      sheet={sheet === 'more'
        ? <PrSheet state={state} pr={pr} view={view} onPick={pick} onClose={() => setSheet(null)} />
        : sheet === 'buddy' && <BuddySheet runId={state.runId} subject={pr.id} base={state.list?.base.shown} onClose={() => setSheet(null)} />}
    >
      {pr.files === 0
        ? <div class="p-scroll"><div class="p-empty"><b>{pr.partial ? 'No code yet' : 'No code changes'}</b><p>{noChangesReason(pr)}</p></div></div>
        : pr.viewer === undefined
          ? <div class="p-scroll"><div class="p-empty"><b>No dyffle view</b><p>The server has no dyffle page for this PR. The Buddy can still read its code.</p></div></div>
          : (
            <ViewerFrame
              key={`${pr.id}:${view}:${pr.resolvedBase.asked}:${reloads}`}
              runId={state.runId}
              pr={pr.id}
              base={pr.resolvedBase.asked}
              title={`dyffle ${view === 'diff' ? 'diff view' : 'map'} of ${pr.repo} · ${prTitle(pr)}`}
              src={view === 'diff' ? pr.viewer.diff : pr.viewer.classic}
            />
          )}
    </PhoneScreen>
  );
}

/** What the bars have no room for, and Finish review: on the server, so it doesn't start the Buddy. */
function PrSheet({ state, pr, view, onPick, onClose }: { readonly state: ReviewState; readonly pr: PrSummary; readonly view: View; readonly onPick: (view: View) => void; readonly onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const loaded = (buddy.state.value?.view ?? null) !== null;
  const failure = buddy.state.value?.failure ?? null;
  const done = buddy.done.value;
  const note = baseFallbackNote(pr);
  const checks = checksView(pr.repo, pr.checks);
  const finish = (): void => {
    setBusy(true);
    void buddy.finish().finally(() => setBusy(false));
  };
  return (
    <Sheet
      title={prTitle(pr)}
      onClose={onClose}
      actions={<button type="button" class={`p-b grow${done ? ' p-ok' : ''}`} disabled={busy || done || !loaded} onClick={finish}>{done ? '✓ Review finished' : 'Finish the review of this PR'}</button>}
    >
      <div class="p-facts">
        {failure !== null && <div class="p-strip e"><div class="p-m">{failure}</div><button type="button" class="p-lnk" onClick={() => buddy.dismissFailure()}>Dismiss</button></div>}
        {state.list !== null && baseToggle(state.list, []) !== null && <section><h3>Compare with</h3><BaseSwitch state={state} shown={{ kind: 'pr', pr: pr.id }} view={view} /></section>}
        {note !== undefined && <p class="p-em">{note}</p>}
        {pr.files > 0 && pr.viewer !== undefined && (
          <section>
            <h3>dyffle's page</h3>
            <div class="p-two"><button type="button" class="p-b" onClick={() => onPick('diff')}>Diff view</button><button type="button" class="p-b" onClick={() => onPick('classic')}>Classic map</button></div>
            <p class="mut">To comment on a line, use the Classic map: open a file, tap the line, then +.</p>
          </section>
        )}
        {pr.files > 0 && (
          <section>
            <h3>Checks</h3>
            <p class="mut">{checks.text}{checks.kind === 'ready' ? prChecks(pr).kind === 'look' ? `: ${prChecks(pr).label}.` : '.' : checks.kind === 'indexing' ? ' dyffle\'s green “No broken references” says nothing until the checks are in.' : '.'}</p>
            {checks.fraction !== undefined && <progress class="p-prog" max={1} value={checks.fraction} aria-label="Checks indexed" />}
          </section>
        )}
        <section><h3>Branches</h3><p class="mono mut">{pr.base} ←<br />{pr.headBranch}</p><p class="mut">{plural(pr.commits, 'commit')}, {plural(pr.files, 'file')} in {pr.repo}</p></section>
      </div>
    </Sheet>
  );
}
