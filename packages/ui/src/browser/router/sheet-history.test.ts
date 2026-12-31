import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SheetHistory } from './sheet-history';
import type { HistoryWindow } from './sheet-history';

/** A browser's history of hash URLs: `back` arrives later, as it does in a browser. */
class FakeWindow implements HistoryWindow {
  public entries: { hash: string; state: unknown }[];
  public index: number;
  private listener: () => void = () => undefined;

  constructor(...entries: { hash: string; state: unknown }[]) {
    this.entries = entries;
    this.index = entries.length - 1;
  }

  public readonly history = {
    page: this as FakeWindow,
    get state(): unknown {
      return this.page.shown.state;
    },
    pushState: (state: unknown, _title: string, url?: string | URL | null) => {
      this.entries = [...this.entries.slice(0, this.index + 1), { hash: String(url), state }];
      this.index += 1;
    },
    replaceState: (state: unknown, _title: string, url?: string | URL | null) => {
      this.entries[this.index] = { hash: String(url), state };
    },
    back: () => {
      setTimeout(() => this.go(-1), 10);
    },
  };

  public get location(): { readonly hash: string } {
    return { hash: this.shown.hash };
  }

  public get shown(): { hash: string; state: unknown } {
    const entry = this.entries[this.index];
    if (entry === undefined) {
      throw new Error('left the app');
    }
    return entry;
  }

  public get urls(): string[] {
    return this.entries.slice(0, this.index + 1).map(entry => entry.hash);
  }

  public addEventListener(_type: 'popstate', listener: () => void): void {
    this.listener = listener;
  }

  /** The user's back (-1) or forward (1). */
  public go(steps: number): void {
    if (this.entries[this.index + steps] !== undefined) {
      this.index += steps;
      this.listener();
    }
  }
}

const at = (hash: string) => ({ hash, state: null });

describe('ui-router: the history entry of an open sheet', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes the sheet on back and stays on the screen', () => {
    const page = new FakeWindow(at('#/runs'), at('#/run/a'));
    const close = vi.fn();
    const closed = new SheetHistory(page).open(close);
    expect(page.urls).toEqual(['#/runs', '#/run/a', '#/run/a']);
    page.go(-1);
    expect(close).toHaveBeenCalledTimes(1);
    closed();
    vi.runAllTimers();
    expect(page.urls).toEqual(['#/runs', '#/run/a']);
  });

  it('leaves no entry behind when the sheet closes another way', () => {
    const page = new FakeWindow(at('#/runs'), at('#/run/a'));
    const close = vi.fn();
    new SheetHistory(page).open(close)();
    vi.runAllTimers();
    expect(page.urls).toEqual(['#/runs', '#/run/a']);
    expect(close).not.toHaveBeenCalled();
    page.go(-1);
    expect(page.location.hash).toBe('#/runs');
  });

  it('gives its entry to the screen a link in the sheet opens', () => {
    const page = new FakeWindow(at('#/run/a'));
    const history = new SheetHistory(page);
    const closed = history.open(vi.fn());
    history.write('#/run/a/rerun', false);
    closed();
    vi.runAllTimers();
    expect(page.urls).toEqual(['#/run/a', '#/run/a/rerun']);
    expect(page.shown.state).toBeNull();
  });

  it('gives its entry to the sheet that follows in the same moment', () => {
    const page = new FakeWindow(at('#/run/a'));
    const history = new SheetHistory(page);
    const first = history.open(vi.fn());
    const close = vi.fn();
    first();
    history.open(close);
    vi.runAllTimers();
    expect(page.urls).toEqual(['#/run/a', '#/run/a']);
    page.go(-1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['back', 'the close button'])('keeps the URL the screen got while the sheet was open, after %s', how => {
    const page = new FakeWindow(at('#/runs'), at('#/review'));
    const history = new SheetHistory(page);
    const closed = history.open(vi.fn());
    history.write('#/review?base=run', true);
    if (how === 'back') {
      page.go(-1);
    }
    closed();
    vi.runAllTimers();
    expect(page.urls).toEqual(['#/runs', '#/review?base=run']);
  });

  it('holds what is asked while it steps back', () => {
    const page = new FakeWindow(at('#/run/a'));
    const history = new SheetHistory(page);
    history.open(vi.fn())();
    vi.advanceTimersByTime(5);
    history.write('#/runs', false);
    const close = vi.fn();
    history.open(close);
    vi.runAllTimers();
    expect(page.urls).toEqual(['#/run/a', '#/runs', '#/runs']);
    page.go(-1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(page.location.hash).toBe('#/runs');
  });

  it('steps off an entry without its sheet: after a reload, and on forward', () => {
    const page = new FakeWindow(at('#/runs'), at('#/run/a'));
    new SheetHistory(page).open(vi.fn());
    const reloaded = new FakeWindow(...page.entries);
    new SheetHistory(reloaded);
    vi.runAllTimers();
    expect(reloaded.urls).toEqual(['#/runs', '#/run/a']);
    reloaded.go(1);
    vi.runAllTimers();
    expect(reloaded.urls).toEqual(['#/runs', '#/run/a']);
  });

  it('goes on when the step back never comes', () => {
    const page = new FakeWindow(at('#/run/a'));
    page.history.back = () => undefined;
    const history = new SheetHistory(page);
    history.open(vi.fn())();
    vi.advanceTimersByTime(5);
    history.write('#/runs', false);
    vi.runAllTimers();
    expect(page.location.hash).toBe('#/runs');
    expect(page.entries.map(entry => entry.state)).toEqual([null, null, null]);
  });
});
