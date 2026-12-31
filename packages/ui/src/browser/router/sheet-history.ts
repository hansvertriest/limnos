/** @mechanic ui-router */

/** What this needs of the browser's window. */
export interface HistoryWindow {
  readonly history: Pick<History, 'state' | 'pushState' | 'replaceState' | 'back'>;
  readonly location: { readonly hash: string };
  addEventListener(type: 'popstate', listener: () => void): void;
}

/** The state of an entry that stands for an open sheet. */
const SHEET_STATE = { limnosSheet: true };

function isSheet(state: unknown): boolean {
  return typeof state === 'object' && state !== null && 'limnosSheet' in state;
}

/** How long a step back may take before it counts as not coming (a frame's own entry was on top). */
const LEAVE_MS = 1000;

/** A step back from our own entry, on its way: the browser goes back later, never at once. */
interface Leaving {
  /** The URL to end on: the entry's last one. */
  readonly shown: string;
  /** The URL the entry below had; unknown after a reload. */
  readonly below: string | undefined;
  /** What was asked of the history meanwhile. */
  readonly waiting: (() => void)[];
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * The history entry of an open sheet, so the phone's back closes the sheet and not the screen. The entry has
 * the URL of the screen under it and lies on top of that screen's own. It never outlives its sheet: closing
 * the sheet another way steps back over it, going on to another screen takes its place, one sheet following
 * another in the same moment takes it over, and one found without a sheet (a reload, forward) is left at once.
 */
export class SheetHistory {
  /** What closes the open sheet. */
  private close: (() => void) | undefined;
  /** The entry we have, if any: the URL under it, and its own, which the screen may rewrite (another base). */
  private entry: { readonly below: string; shown: string } | undefined;
  private leaving: Leaving | undefined;

  constructor(private readonly page: HistoryWindow) {
    page.addEventListener('popstate', () => this.arrived());
    if (isSheet(page.history.state)) {
      this.leave(undefined);
    }
  }

  /** A sheet opened; `close` is called when the user goes back. Answers what to call once it is closed. */
  public open(close: () => void): () => void {
    this.close = close;
    this.run(() => {
      if (this.close !== undefined && this.entry === undefined) {
        const { hash } = this.page.location;
        this.entry = { below: hash, shown: hash };
        this.page.history.pushState(SHEET_STATE, '', hash);
      }
    });
    return () => {
      if (this.close !== close) {
        return;
      }
      this.close = undefined;
      // Later: a link or a next sheet, in the same moment, may take the entry over.
      setTimeout(() => {
        if (this.close === undefined && this.entry !== undefined) {
          this.leave(this.entry.below);
        }
      });
    };
  }

  /** Writes the URL of a screen: as a new entry, which takes the place of a sheet's, or over the one shown. */
  public write(hash: string, replace: boolean): void {
    this.run(() => {
      const { history } = this.page;
      if (replace) {
        history.replaceState(history.state, '', hash);
        if (this.entry !== undefined) {
          this.entry.shown = hash;
        }
      } else if (this.entry !== undefined) {
        history.replaceState(null, '', hash);
        this.entry = undefined;
      } else {
        history.pushState(null, '', hash);
      }
    });
  }

  /** Now, or when the step back that is on its way has arrived. */
  private run(work: () => void): void {
    if (this.leaving === undefined) {
      work();
    } else {
      this.leaving.waiting.push(work);
    }
  }

  private leave(below: string | undefined): void {
    this.entry = undefined;
    const timer = setTimeout(() => {
      // It didn't come: the entry stays, as an ordinary one.
      this.page.history.replaceState(null, '', this.page.location.hash);
      this.settle();
    }, LEAVE_MS);
    this.leaving = { shown: this.page.location.hash, below, waiting: [], timer };
    this.page.history.back();
  }

  private settle(): void {
    const { leaving } = this;
    this.leaving = undefined;
    clearTimeout(leaving?.timer);
    leaving?.waiting.forEach(work => work());
  }

  /** The history moved. This runs before the router reads the URL. */
  private arrived(): void {
    const { history } = this.page;
    const onSheet = isSheet(history.state);
    if (this.leaving !== undefined) {
      if (onSheet) {
        history.back();
        return;
      }
      this.keepUrl(this.leaving.below, this.leaving.shown);
      this.settle();
    } else if (onSheet) {
      if (this.entry === undefined) {
        this.leave(undefined);
      }
    } else if (this.entry !== undefined) {
      const { entry, close } = this;
      this.entry = undefined;
      this.close = undefined;
      this.keepUrl(entry.below, entry.shown);
      close?.();
    }
  }

  /** Back on the entry under ours, the screen keeps the URL it had last. Anywhere else the URL is the entry's own. */
  private keepUrl(below: string | undefined, shown: string): void {
    const { history, location } = this.page;
    if (location.hash !== shown && (below === undefined || location.hash === below)) {
      history.replaceState(history.state, '', shown);
    }
  }
}
