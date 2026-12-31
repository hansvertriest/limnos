import { levelKey, parentOf } from '../../router/ui-router';
import type { Route } from '../../router/ui-router';

/**
 * Where each phone page was scrolled to. The pages opened form a trail: a new level opens at the top,
 * a page already on the trail (‹, the browser's back, a tab) opens where it was left.
 */
export class ScrollMemory {
  private trail: { readonly key: string; top: number; scrolled: boolean }[] = [];

  /** Enters a route's page and answers where it opens. */
  public enter(route: Route): number {
    const key = levelKey(route);
    const last = this.trail.at(-1);
    if (last?.key === key) {
      return last.top;
    }
    const index = this.trail.findIndex(page => page.key === key);
    if (index >= 0 && !isBelow(route, last?.key)) {
      this.trail = this.trail.slice(0, index + 1);
      return this.trail[index]?.top ?? 0;
    }
    this.trail = [...this.trail.filter(page => page.key !== key), { key, top: 0, scrolled: false }];
    return 0;
  }

  /** The page shown now was scrolled. */
  public remember(top: number): void {
    const last = this.trail.at(-1);
    if (last !== undefined) {
      last.top = top;
      last.scrolled = true;
    }
  }

  /** Whether the page shown now was opened anew and never scrolled. */
  public get untouched(): boolean {
    return this.trail.at(-1)?.scrolled !== true;
  }
}

/** Whether a route lies under the page with this key: opening it goes down, not back. */
function isBelow(route: Route, key: string | undefined): boolean {
  for (let above = parentOf(route); above !== undefined; above = parentOf(above)) {
    if (levelKey(above) === key) {
      return true;
    }
  }
  return false;
}
