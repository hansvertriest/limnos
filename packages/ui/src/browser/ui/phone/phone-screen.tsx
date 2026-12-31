import type { ComponentChildren, RefObject } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { levelKey, parentOf } from '../../router/ui-router';
import type { Route } from '../../router/ui-router';
import { api, router, runsList } from '../../services';
import { ForgeIcon } from './icons';
import { MoreSheet, PhoneNav } from './phone-nav';
import { ScrollMemory } from './scroll-memory';

const scrolled = new ScrollMemory();

/**
 * The frame every phone screen fills: the top bar, the offline strip, the one scroller and the
 * bottom bar, in a column as tall as the screen. A root screen gets the logo and the tabs; an opened
 * one gets ‹ to its parent, and `actions` in place of the tabs. `actions` on a root screen sit in a
 * bar above its tabs. While the server is out of reach the content stays, dimmed, and the actions
 * are off.
 */
export function PhoneScreen({ route = router.route.value, title, subtitle, mono = false, right, actions, notice, sheet, fill = false, fromEnd = false, onRetry, children }: {
  /** The level shown, when it isn't the URL's: ‹ and the scroll follow it. */
  readonly route?: Route;
  readonly title: ComponentChildren;
  /** The quiet second line of an opened screen. */
  readonly subtitle?: ComponentChildren;
  /** The title is an id or a path. */
  readonly mono?: boolean;
  /** At the right of the top bar: a count on a root screen, a `p-ib` button on an opened one. */
  readonly right?: ComponentChildren;
  /** The screen's own buttons (`p-b`), in the bottom bar. */
  readonly actions?: ComponentChildren;
  /** What went wrong with an action: a strip above the bottom bar. */
  readonly notice?: ComponentChildren;
  /** The open `Sheet`, if any. */
  readonly sheet?: ComponentChildren;
  /** The children fill the space between the bars and scroll by themselves (a frame), instead of in the scroller; the bars are slim. */
  readonly fill?: boolean;
  /** Opens at the end of its content (a failed step's log), and stays there while it loads, until the user scrolls. */
  readonly fromEnd?: boolean;
  /** What Retry does besides reconnecting. */
  readonly onRetry?: () => void;
  readonly children: ComponentChildren;
}) {
  const online = api.online.value;
  const parent = parentOf(route);
  const [more, setMore] = useState(false);
  const scroller = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const onScroll = useLevelScroll(route, scroller, content, fromEnd);
  const retry = (): void => {
    runsList.stop();
    runsList.start();
    onRetry?.();
  };
  const dim = online ? '' : ' dim';
  return (
    <>
      <header class={`p-top${parent === undefined ? ' root' : ''}${fill ? ' slim' : ''}`}>
        {parent === undefined
          ? <ForgeIcon />
          : <a class="p-ib" href={router.href(parent)} aria-label="Back">‹</a>}
        <div class="p-tt">
          <h1 class={mono ? 'mono' : ''}>{title}</h1>
          {subtitle !== undefined && <div class="p-t2">{subtitle}</div>}
        </div>
        {right}
      </header>
      {!online && (
        <div class="p-offline" role="status">
          <i class="g F" />
          <div class="p-m"><b>Can't reach the server</b><br /><span class="mut">Showing what was last loaded.</span></div>
          <button type="button" class="p-lnk" onClick={retry}>Retry</button>
        </div>
      )}
      {fill
        ? <main class={`p-fill${dim}`}>{children}</main>
        : <main class="p-ct" ref={scroller} onScroll={onScroll}><div class={`p-in${dim}`} ref={content}>{children}</div></main>}
      {notice !== undefined && <div class="p-notice" role="alert">{notice}</div>}
      {actions !== undefined && <div class={`p-bar${fill ? ' slim' : ''}${dim}`} inert={!online}>{actions}</div>}
      {parent === undefined && <PhoneNav current={route.screen} onMore={() => setMore(true)} />}
      {actions === undefined && parent !== undefined && <div class="p-edge" />}
      {sheet}
      {more && <MoreSheet onClose={() => setMore(false)} />}
    </>
  );
}

/**
 * Opens each level at the top (or, `fromEnd`, at its end), and one gone back to where it was left. Its content may
 * still be loading then, also above the place shown, so the place is put back at each change of the page's height
 * until the user touches it. The browser's own correction (scroll anchoring) is off meanwhile: it would move the
 * page along with what loads.
 */
function useLevelScroll(route: Route, scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>, fromEnd: boolean): () => void {
  const waiting = useRef(false);
  useLayoutEffect(() => {
    const top = scrolled.enter(route);
    const element = scroller.current;
    if (element === null || content.current === null) {
      return undefined;
    }
    const toEnd = fromEnd && scrolled.untouched;
    const place = (): void => {
      element.scrollTop = toEnd ? element.scrollHeight : top;
    };
    if (!toEnd && top === 0) {
      place();
      return undefined;
    }
    waiting.current = true;
    element.style.overflowAnchor = 'none';
    place();
    const observer = new ResizeObserver(place);
    const gestures = ['pointerdown', 'wheel', 'keydown'] as const;
    const stop = (): void => {
      waiting.current = false;
      element.style.overflowAnchor = '';
      observer.disconnect();
      gestures.forEach(type => element.removeEventListener(type, stop));
    };
    gestures.forEach(type => element.addEventListener(type, stop, { passive: true }));
    observer.observe(content.current);
    return stop;
  }, [levelKey(route), fromEnd]);
  return () => {
    if (!waiting.current && scroller.current !== null) {
      scrolled.remember(scroller.current.scrollTop);
    }
  };
}
