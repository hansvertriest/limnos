import { useEffect, useRef, useState } from 'preact/hooks';
import type { Run, RunReview } from '../../contract/ui-api-contract';
import { reviewBadge, reviewSummary, summaryParts } from '../presentation/review-presentation';
import { api, reviewMarks, router } from '../services';
import { useResource } from './use-resource';

const REPOLL_INDEXING_MS = 3000;

/**
 * The run's PR summaries for the run header, asked once per run status (asking also starts dyffle's
 * indexing in the background) and again every few seconds while a repo is still indexing.
 * The last answer stays while a new one loads, so the strip doesn't flicker.
 */
export function useRunReview(run: Run): RunReview | null {
  const [tick, setTick] = useState(0);
  const hasRepos = Object.keys(run.repos).length > 0;
  const resource = useResource<RunReview>(hasRepos ? `review:${run.id}:${run.status}:${tick}` : null, () => api.getReview(run.id));
  const last = useRef<RunReview | null>(null);
  if (resource.kind === 'ready') {
    last.current = resource.value;
  }
  const value = resource.kind === 'ready' ? resource.value : last.current?.runId === run.id ? last.current : null;
  const indexing = value !== null && reviewSummary(value).indexing;
  useEffect(() => {
    if (!indexing || resource.kind !== 'ready') {
      return;
    }
    const timer = setTimeout(() => setTick(n => n + 1), REPOLL_INDEXING_MS);
    return () => clearTimeout(timer);
  }, [indexing, resource.kind, tick]);
  return value;
}

/** The run header's primary action: Review changes ▸ (Review so far ▸ while running), or a dimmed No code changes. */
export function ReviewButton({ run, review }: { readonly run: Run; readonly review: RunReview | null }) {
  if (Object.keys(run.repos).length === 0) {
    return null;
  }
  const summary = review === null ? null : reviewSummary(review);
  if (summary !== null && !summary.changed && run.status !== 'running') {
    return <button class="pri" disabled title="No step committed code to the run's repos">No code changes</button>;
  }
  return (
    <a class="pri" style={{ textDecoration: 'none' }} href={router.href({ screen: 'review', runId: run.id })}>
      {run.status === 'running' ? 'Review so far ▸' : 'Review changes ▸'}
    </a>
  );
}

/** The dyffle strip under the run's facts: what changed, what needs a look, and whether you reviewed it. */
export function ReviewStrip({ run, review }: { readonly run: Run; readonly review: RunReview | null }) {
  if (review === null) {
    return null;
  }
  const summary = reviewSummary(review);
  const badge = reviewBadge(reviewMarks.progress(run.id));
  return (
    <div class="strip rvsum">
      <b>dyffle</b>
      <span>
        {summaryParts(summary).join(' · ')}
        {summary.changed && <span class={badge?.done === true ? 'fnt' : 'rvnr'}> · {badge?.word ?? 'not reviewed yet'}</span>}
      </span>
    </div>
  );
}
