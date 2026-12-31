import type { Route } from '../../router/ui-router';
import { PhoneForge } from './forge';
import { PhoneNewRun } from './new-run';
import { PhoneRerun } from './rerun';
import { PhoneReview } from './review';
import { PhoneRun } from './run';
import { PhoneRuns } from './runs';
import { PhoneValidate } from './validate';

/** The phone's app: the screen the route names, each filling a {@link PhoneScreen}. */
export function PhoneShell({ route }: { readonly route: Route }) {
  switch (route.screen) {
    case 'run':
      return <PhoneRun key={route.runId} runId={route.runId} node={route.node} tab={route.tab} />;
    case 'review':
      return <PhoneReview key={route.runId} route={route} />;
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
