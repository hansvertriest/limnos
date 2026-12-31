import type { Route } from '../../router/ui-router';
import { runName } from '../../presentation/node-presentation';
import { HomeScreen } from '../home-screen';
import { NewRunScreen } from '../new-run-screen';
import { RerunScreen } from '../rerun-screen';
import { ReviewScreen } from '../review-screen';
import { RunScreen } from '../run-screen';
import { RunsScreen } from '../runs-screen';
import { ValidateScreen } from '../validate-screen';
import { PhoneScreen } from './phone-screen';

/** The phone's app: the screen the route names, each filling a {@link PhoneScreen}. */
export function PhoneShell({ route }: { readonly route: Route }) {
  switch (route.screen) {
    // The run and the review keep the desktop's one page per run (its node or subject is part of it),
    // so ‹ and the scroll go by that page, not by the URL's node or subject.
    case 'run':
      return <PhoneScreen route={{ screen: 'run', runId: route.runId }} title="Run" subtitle={<RunLabel id={route.runId} />}><RunScreen runId={route.runId} node={route.node} tab={route.tab} /></PhoneScreen>;
    case 'review':
      return (
        <PhoneScreen route={{ screen: 'review', runId: route.runId }} title="Review" subtitle={<RunLabel id={route.runId} />}>
          <ReviewScreen runId={route.runId} subject={route.subject} output={route.output} view={route.view} base={route.base} />
        </PhoneScreen>
      );
    case 'rerun':
      return <PhoneScreen title="Reforge or patch" subtitle={<RunLabel id={route.runId} />}><RerunScreen key={route.runId} runId={route.runId} from={route.from} mode={route.mode} fixes={route.fixes} /></PhoneScreen>;
    case 'new':
      return <PhoneScreen title="New run"><NewRunScreen pipeline={route.pipeline} /></PhoneScreen>;
    case 'validate':
      return <PhoneScreen title="Validate"><ValidateScreen path={route.path} /></PhoneScreen>;
    case 'runs':
      return <PhoneScreen title="Runs"><RunsScreen pipeline={route.pipeline} /></PhoneScreen>;
    case 'home':
      return <PhoneScreen title="Forge"><HomeScreen /></PhoneScreen>;
  }
}

/** A run as the second line of an opened screen: its name and quiet tag. */
export function RunLabel({ id }: { readonly id: string }) {
  const { name, tag, full } = runName(id);
  return <>{name}{tag !== undefined && name !== full && ` ${tag}`}</>;
}
