import { useEffect } from 'preact/hooks';
import type { Route } from '../router/ui-router';
import { api, router, runsList, theme } from '../services';
import { Logo } from './glyph';
import { NewRunScreen } from './new-run-screen';
import { RerunScreen } from './rerun-screen';
import { RunScreen } from './run-screen';
import { RunsScreen } from './runs-screen';
import { ValidateScreen } from './validate-screen';

/** The shell: top bar (nav, server state, theme) and the screen the route names. */
export function App() {
  const route = router.route.value;
  const light = theme.name.value === 'ash';
  useEffect(() => {
    runsList.start();
    return () => runsList.stop();
  }, []);
  useEffect(() => {
    document.body.style.background = light ? '#f5f2ed' : '#0f0e0d';
    const root = document.getElementById('lm');
    root?.classList.toggle('ash', light);
  }, [light]);
  const online = api.online.value;
  const nav = route.screen === 'run' || route.screen === 'rerun' ? 'runs' : route.screen;
  return (
    <>
      <header class="top">
        <Logo />
        <nav>
          <a class={`nv${nav === 'runs' ? ' on' : ''}`} href={router.href({ screen: 'runs' })} style={{ textDecoration: 'none' }}>Runs</a>
          <a class={`nv${nav === 'new' ? ' on' : ''}`} href={router.href({ screen: 'new' })} style={{ textDecoration: 'none' }}>New run</a>
          <a class={`nv${nav === 'validate' ? ' on' : ''}`} href={router.href({ screen: 'validate' })} style={{ textDecoration: 'none' }}>Validate</a>
          <span class="nv later" title="Metrics across pipeline versions come later">Metrics · later</span>
        </nav>
        <span class="sp" />
        <div class={`srv${online ? '' : ' off'}`}><i />{online ? location.host : 'server unreachable'}</div>
        <button class="mt" title="Basalt / ash" onClick={() => theme.toggle()}>{light ? '◐ ash' : '◑ basalt'}</button>
      </header>
      <div class="body">
        <main><Screen route={route} /></main>
      </div>
    </>
  );
}

/** The screen the route names. */
function Screen({ route }: { readonly route: Route }) {
  switch (route.screen) {
    case 'run':
      return <RunScreen runId={route.runId} node={route.node} tab={route.tab} />;
    case 'rerun':
      return <RerunScreen key={route.runId} runId={route.runId} from={route.from} mode={route.mode} />;
    case 'new':
      return <NewRunScreen pipeline={route.pipeline} />;
    case 'validate':
      return <ValidateScreen path={route.path} />;
    case 'runs':
      return <RunsScreen pipeline={route.pipeline} />;
  }
}

/** The banner of the offline state, with Retry. */
export function OfflineBanner({ onRetry }: { readonly onRetry: () => void }) {
  return (
    <div class="ban">
      <i class="g F" />
      <span>Can't reach the Limnos server at <code>{location.host}</code>. Is <code>limnos ui</code> still running? Runs keep going without it; they are written to <code>runs/</code>.</span>
      <span class="sp" />
      <button class="sec" onClick={onRetry}>Retry</button>
    </div>
  );
}
