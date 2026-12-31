import { useEffect } from 'preact/hooks';
import { runName } from '../../presentation/node-presentation';
import type { Route } from '../../router/ui-router';
import { api, buddy, review, router, runView } from '../../services';
import { askedSubject, selectedOutput, selectedPr, shownFromUrl, subjectOf, urlBaseStale } from '../../state/review-reducer';
import { Skeleton } from '../glyph';
import { PhoneScreen } from './phone-screen';
import { OutputScreen } from './review-output';
import { Overview } from './review-overview';
import { PrScreen } from './review-pr';
import { RunLabel } from './run-card';

/**
 * A run's review on a phone, two levels: the overview, then one PR or one step output. The route says
 * which, never the store's `shown`, which always falls back to a first subject (r49). The buddy of the
 * subject shown is only followed: its sheet starts it (r46). Render it with the run as its key.
 */
export function PhoneReview({ route }: { readonly route: Extract<Route, { screen: 'review' }> }) {
  const { runId, base } = route;
  useEffect(() => {
    review.open(runId, undefined, undefined, base);
    runView.open(runId);
    return () => {
      review.close();
      runView.close();
      buddy.close();
    };
  }, []);
  useEffect(() => {
    review.setBase(base ?? null);
  }, [base]);
  const state = review.state.value;
  // A base the run doesn't offer fell back to the default: the URL stops naming it.
  useEffect(() => {
    const latest = review.state.peek();
    if (latest !== null && urlBaseStale(base, latest)) {
      const { base: _dropped, ...rest } = route;
      router.navigate(rest, { replace: true });
    }
  }, [base, state?.base]);
  // A phone that slept missed a poll, which ends the polling: ask again once the server answers.
  const online = api.online.value;
  useEffect(() => {
    if (online && review.state.peek()?.listError?.missing === false) {
      review.update();
    }
  }, [online]);

  const asked = shownFromUrl(route.subject, route.output);
  const found = asked === undefined || state === null ? undefined : askedSubject(state, asked);
  const subject = typeof found === 'object' ? subjectOf(found) : undefined;
  const shownBase = state?.list?.base.shown;
  useEffect(() => {
    if (subject === undefined) {
      buddy.close();
    } else {
      buddy.follow(runId, subject, shownBase);
    }
  }, [subject, shownBase]);

  if (state?.listError?.missing === true) {
    return (
      <PhoneScreen title="Review">
        <div class="p-empty"><b>No such run</b><p>There is no run <span class="mono">{runId}</span> in <code>runs/</code>.</p><a class="p-b" href={router.href({ screen: 'runs' })}>Back to Runs</a></div>
      </PhoneScreen>
    );
  }
  if (state === null || found === 'loading') {
    return <PhoneScreen title="Review" subtitle={<RunLabel id={runId} />} onRetry={() => review.update()}><div class="p-pad"><Skeleton lines={8} full /></div></PhoneScreen>;
  }
  if (typeof found === 'object') {
    const shown = { ...state, shown: found };
    const pr = selectedPr(shown);
    if (pr !== undefined) {
      return <PrScreen key={pr.id} state={shown} pr={pr} view={route.view ?? 'diff'} />;
    }
    const picked = selectedOutput(shown);
    if (picked !== undefined) {
      return <OutputScreen key={`${picked.node.path}/${picked.output?.name ?? ''}`} state={shown} node={picked.node} output={picked.output} />;
    }
  }
  if (found === undefined) {
    return <Overview state={state} />;
  }
  const failed = asked?.kind === 'pr' ? state.listError?.message : state.stepsError;
  return (
    <PhoneScreen title="Review" subtitle={<RunLabel id={runId} />} onRetry={() => review.update()}>
      <div class="p-empty">
        {typeof failed === 'string'
          ? <><b>Couldn't load it</b><p>{failed}</p><button type="button" class="p-b" onClick={() => review.update()}>Retry</button></>
          : <><b>Not in this review</b><p>{runName(runId).name} has no <span class="mono">{asked?.kind === 'step' ? asked.path : asked?.pr}</span>.</p></>}
      </div>
    </PhoneScreen>
  );
}
