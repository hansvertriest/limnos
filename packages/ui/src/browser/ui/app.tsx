import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { pageKey } from '../router/ui-router';
import type { Route } from '../router/ui-router';
import { api, phone, router, runsList, theme } from '../services';
import { Logo } from './glyph';
import { HomeScreen } from './home-screen';
import { NewRunScreen } from './new-run-screen';
import { PhoneShell } from './phone/phone-shell';
import { RerunScreen } from './rerun-screen';
import { ReviewScreen } from './review-screen';
import { RunScreen } from './run-screen';
import { RunsScreen } from './runs-screen';
import { ValidateScreen } from './validate-screen';

/** The app: the theme, the run list and the shell that fits the screen, a phone's or the desktop's. */
export function App() {
  const route = router.route.value;
  const isPhone = phone.value;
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
  // Before the first paint, so no desktop layout flashes by.
  useLayoutEffect(() => {
    document.getElementById('lm')?.classList.toggle('phone', isPhone);
  }, [isPhone]);
  return isPhone ? <PhoneShell route={route} /> : <DesktopShell route={route} />;
}

/** The desktop's shell: top bar (nav, server state, theme) and the screen the route names. */
function DesktopShell({ route }: { readonly route: Route }) {
  const light = theme.name.value === 'ash';
  // A new screen or run opens at the top; a new node or tab on the same run keeps the user's place.
  const main = useRef<HTMLElement>(null);
  const page = pageKey(route);
  useEffect(() => {
    main.current?.scrollTo(0, 0);
    window.scrollTo(0, 0);
  }, [page]);
  const online = api.online.value;
  const nav = route.screen === 'run' || route.screen === 'rerun' || route.screen === 'review' ? 'runs' : route.screen;
  return (
    <>
      <header class="top">
        <Logo />
        <nav>
          <a class={`nv${nav === 'home' ? ' on' : ''}`} href={router.href({ screen: 'home' })} style={{ textDecoration: 'none' }}>Forge</a>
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
        <main ref={main}><Screen route={route} /></main>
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
      return <RerunScreen key={route.runId} runId={route.runId} from={route.from} mode={route.mode} fixes={route.fixes} />;
    case 'review':
      return <ReviewScreen runId={route.runId} subject={route.subject} output={route.output} view={route.view} base={route.base} />;
    case 'new':
      return <NewRunScreen pipeline={route.pipeline} />;
    case 'validate':
      return <ValidateScreen path={route.path} />;
    case 'runs':
      return <RunsScreen pipeline={route.pipeline} />;
    case 'home':
      return <HomeScreen />;
  }
}
