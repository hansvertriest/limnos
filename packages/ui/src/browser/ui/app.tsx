import { useEffect } from 'preact/hooks';
import { api, router, runsList, theme } from '../services';
import { Logo } from './glyph';
import { RunScreen } from './run-screen';
import { RunsScreen } from './runs-screen';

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
          <button class="nv" disabled title="New run comes with the forms (next build step)">New run</button>
          <button class="nv" disabled title="Validate comes with the forms (next build step)">Validate</button>
          <span class="nv later" title="Metrics across pipeline versions come later">Metrics · later</span>
        </nav>
        <span class="sp" />
        <div class={`srv${online ? '' : ' off'}`}><i />{online ? location.host : 'server unreachable'}</div>
        <button class="mt" title="Basalt / ash" onClick={() => theme.toggle()}>{light ? '◐ ash' : '◑ basalt'}</button>
      </header>
      <div class="body">
        <main>
          {route.screen === 'run'
            ? <RunScreen runId={route.runId} node={route.node} tab={route.tab} />
            : route.screen === 'runs'
              ? <RunsScreen pipeline={route.pipeline} />
              : <Later screen={route.screen} />}
        </main>
      </div>
    </>
  );
}

function Later({ screen }: { readonly screen: string }) {
  return (
    <div class="empty" style={{ padding: '70px 0' }}>
      <div class="big">Not here yet</div>
      The {screen === 'rerun' ? 'Reforge / Patch' : screen === 'new' ? 'New run' : 'Validate'} form comes in the next build step.
      Until then, use the CLI.
      <div class="act" style={{ justifyContent: 'center' }}><a class="sec" href={router.href({ screen: 'runs' })}>Back to runs</a></div>
    </div>
  );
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
