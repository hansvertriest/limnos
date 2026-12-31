import type { Route } from '../../router/ui-router';
import { ReviewScreen } from '../review-screen';
import { PhoneForge } from './forge';
import { PhoneNewRun } from './new-run';
import { PhoneScreen } from './phone-screen';
import { PhoneRerun } from './rerun';
import { PhoneRun } from './run';
import { RunLabel } from './run-card';
import { PhoneRuns } from './runs';
import { PhoneValidate } from './validate';

/** The phone's app: the screen the route names, each filling a {@link PhoneScreen}. */
export function PhoneShell({ route }: { readonly route: Route }) {
  switch (route.screen) {
    case 'run':
      return <PhoneRun key={route.runId} runId={route.runId} node={route.node} tab={route.tab} />;
    // The review keeps the desktop's one page per run (its subject is part of it), so ‹ and the
    // scroll go by that page, not by the URL's subject.
    case 'review':
      return (
        <PhoneScreen route={{ screen: 'review', runId: route.runId }} title="Review" subtitle={<RunLabel id={route.runId} />}>
          <ReviewScreen runId={route.runId} subject={route.subject} output={route.output} view={route.view} base={route.base} />
        </PhoneScreen>
      );
    case 'rerun':
      return <PhoneRerun key={route.runId} runId={route.runId} from={route.from} mode={route.mode} fixes={route.fixes} />;
    case 'new':
      return <PhoneNewRun pipeline={route.pipeline} />;
    case 'validate':
      return <PhoneValidate path={route.path} />;
    case 'runs':
      return <PhoneRuns pipeline={route.pipeline} />;
    case 'home':
      return <PhoneForge />;
  }
}
