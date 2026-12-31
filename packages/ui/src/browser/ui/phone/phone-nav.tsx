import type { ComponentChildren } from 'preact';
import type { Route } from '../../router/ui-router';
import { api, router, theme } from '../../services';
import { ForgeIcon, MoreIcon, NewRunIcon, RunsIcon } from './icons';
import { Sheet } from './sheet';

/** The bottom bar of the root screens: Forge, Runs, New run and More (Validate lives under it). */
export function PhoneNav({ current, onMore }: { readonly current: Route['screen']; readonly onMore: () => void }) {
  const tab = (to: 'home' | 'runs' | 'new', label: string, icon: ComponentChildren) => (
    <a class={`p-tab${current === to ? ' on' : ''}`} href={router.href({ screen: to })} aria-current={current === to ? 'page' : undefined}>{icon}<span>{label}</span></a>
  );
  return (
    <nav class="p-nav" aria-label="Main">
      {tab('home', 'Forge', <ForgeIcon />)}
      {tab('runs', 'Runs', <RunsIcon />)}
      {tab('new', 'New run', <NewRunIcon />)}
      <button type="button" class={`p-tab${current === 'validate' ? ' on' : ''}`} aria-haspopup="dialog" onClick={onMore}><MoreIcon /><span>More</span></button>
    </nav>
  );
}

/** What has no tab of its own: the theme, Validate and which server this is. */
export function MoreSheet({ onClose }: { readonly onClose: () => void }) {
  const name = theme.name.value;
  const online = api.online.value;
  return (
    <Sheet title="More" flush onClose={onClose}>
      <div class="p-pad">
        <div class="p-lab" id="p-theme">Theme</div>
        <div class="p-seg" role="group" aria-labelledby="p-theme">
          <button type="button" class={name === 'basalt' ? 'on' : ''} aria-pressed={name === 'basalt'} onClick={() => theme.set('basalt')}>Basalt</button>
          <button type="button" class={name === 'ash' ? 'on' : ''} aria-pressed={name === 'ash'} onClick={() => theme.set('ash')}>Ash</button>
        </div>
      </div>
      <a class="p-row" href={router.href({ screen: 'validate' })} onClick={onClose}><span class="p-m">Validate a pipeline</span><span class="p-chev" aria-hidden="true">›</span></a>
      <div class="p-row">
        <i class={`g ${online ? 'S' : 'F'}`} />
        <span class="p-m">Server <span class="mono mut">{location.host}</span>{!online && ' is out of reach'}</span>
      </div>
    </Sheet>
  );
}
