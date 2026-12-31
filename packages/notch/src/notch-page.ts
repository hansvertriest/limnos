/**
 * @mechanic notch-page
 * @responsibility Be the notch's browser entry: read the geometry the shell passed, start the store, run the 12 fps loop and expose the expand hook to the shell.
 * @hides The composition root of @limnos/notch's own bundle (`static/notch.html` + `static/notch/notch.js`), served on the API's origin because ui-server mounts that folder. Building the kit's client against its own origin, parsing the query, stopping the loop while the page is hidden, the transparent background, and a still frame per change of what it shows (`notchStillKey`, the clock left out) under reduced motion, where a run-start flare's one lip flash stays on screen a moment before the settled still. It never registers the offline shell's service worker.
 * @interface `notch.html?w=&h=&real=` and the hook `window.limnosNotch.setExpanded(bool)`.
 * @dependsOn ui-browser-kit, notch-view-store, notch-scene, notch-renderer, notch-shell-protocol, ui-api-client
 * @rejected A `#/notch` route in the app: it loads the whole app into an always-on overlay. `file://` plus CORS: every route and the stream would need it, and the localhost guard a hole.
 */
import { computed, effect } from '@preact/signals';
import { seededRandom, UiApiClient } from '@limnos/ui/browser-kit';
import { NotchRenderer } from './notch-renderer';
import { NOTCH_FPS, NotchScene } from './notch-scene';
import { parseNotchQuery } from './notch-shell-protocol';
import type { NotchHook } from './notch-shell-protocol';
import { notchStillKey } from './notch-view-state';
import { NotchViewStore } from './notch-view-store';

declare global {
  interface Window {
    limnosNotch?: NotchHook;
  }
}

/** Ticks a still frame is advanced by under reduced motion, so the expand settles before it is drawn. */
const SETTLE_TICKS = NOTCH_FPS;
/** How long a run-start flare's lip flash shows under reduced motion before the settled still. */
const FLASH_MS = 400;
/** Ticks that carry a still past the flash. */
const FLASH_TICKS = 6;

class NotchPage implements NotchHook {
  private readonly store = new NotchViewStore(new UiApiClient());
  private readonly scene: NotchScene;
  private readonly renderer: NotchRenderer;
  private readonly still: boolean;
  private expanded = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(root: HTMLElement) {
    const geometry = parseNotchQuery(window.location.search);
    this.still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.scene = new NotchScene(geometry, seededRandom(Date.now() >>> 0), { reducedMotion: this.still });
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    root.append(canvas);
    this.renderer = new NotchRenderer(canvas, Math.max(1, window.devicePixelRatio || 1));
  }

  public start(): void {
    this.store.start();
    if (this.still) {
      // The store re-projects twice a second; the still is redrawn only when what it shows
      // changes, not when only the clock moved.
      const key = computed(() => notchStillKey(this.store.state.value));
      effect(() => {
        void key.value;
        this.drawStill(SETTLE_TICKS);
      });
      return;
    }
    document.addEventListener('visibilitychange', () => this.follow());
    this.follow();
  }

  public setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    if (this.still) {
      this.drawStill(SETTLE_TICKS);
    }
  }

  /** Runs the loop while the page is shown and stops it while it is hidden. */
  private follow(): void {
    if (document.hidden && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    } else if (!document.hidden && this.timer === null) {
      this.timer = setInterval(() => this.tick(), 1000 / NOTCH_FPS);
    }
  }

  private tick(): void {
    this.scene.step(this.store.state.value, this.expanded);
    this.renderer.draw(this.scene.frame());
  }

  private drawStill(ticks: number, flash = true): void {
    if (this.flashTimer !== null) {
      clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }
    // peek: inside the effect only the still key may subscribe, not the state itself.
    const state = this.store.state.peek();
    for (let i = 0; i < Math.max(1, ticks); i++) {
      this.scene.step(state, this.expanded);
      if (flash && this.scene.holding) {
        // A run just went into the fire: show its one flash, then settle.
        this.renderer.draw(this.scene.frame());
        const left = ticks - i - 1;
        this.flashTimer = setTimeout(() => this.drawStill(Math.max(left, FLASH_TICKS), false), FLASH_MS);
        return;
      }
    }
    this.renderer.draw(this.scene.frame());
  }
}

const root = document.getElementById('notch');
if (root !== null) {
  const page = new NotchPage(root);
  window.limnosNotch = { setExpanded: expanded => page.setExpanded(expanded) };
  page.start();
}
