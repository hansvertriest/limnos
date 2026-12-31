/**
 * @mechanic ui-router
 * @responsibility Map the browser's URL to a screen and its selection.
 * @hides Hash routes: home (`#/`, also any empty or unknown hash), runs, run/:id with node path and tab, new, validate, run/:id/rerun with from, mode and the repo whose fix list fills the extra context, run/:id/review with the subject shown (a PR, or a step and its output; the old `pr=` still reads) and the review base (`base=run|parent`, written only when the user picked one, so a link without it opens the run's default). Hides parsing and writing them, and the phone's levels: which screen each lies under (a PR or a step output under the review overview, that under its run, a run under the runs; a step and a rerun form under their run), and that each level, node and subject is a page of its own there, while on the desktop they share one page's scroll. So a node, tab, review base or rerun form can be linked and survives a reload. Hides the history entry of a phone's open sheet, which makes back close the sheet first and never outlives it.
 * @interface the `route` signal { screen, … }; navigate(route, { replace? }); href(route); follow(href) goes where a link in a sheet leads; sheetOpened(close) → closed(), around a phone's sheet; pageKey(route) → the desktop page it belongs to; for the phone's shell levelKey(route) → its page there, and parentOf(route) → the route ‹ goes to, or none on a root screen.
 * @rejected A router library: seven routes don't need one; and no URL state at all, which loses the selection on reload.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal, Signal } from '@preact/signals';
import { SheetHistory } from './sheet-history';

/** A screen and what it shows. Node paths are storage step-paths (`build/02-auth-api/implement`). */
export type Route =
  | { readonly screen: 'home' }
  | { readonly screen: 'runs'; readonly pipeline?: string }
  | { readonly screen: 'run'; readonly runId: string; readonly node?: string; readonly tab?: string }
  /** The Reforge / Patch form; `fixes` names the repo whose review fix list fills in the extra context. */
  | { readonly screen: 'rerun'; readonly runId: string; readonly from?: string; readonly mode?: 'reforge' | 'patch'; readonly fixes?: string }
  /**
   * A run's review: the `subject` shown by its subject key (a PR's id, `<repo>` or `<repo>:<n>`, or
   * `~steps/<storage path>` with the step's `output`), a PR in dyffle's `view` (diff, the default, or classic),
   * and the review `base` the user picked (absent: the run's default, which only the server decides).
   */
  | { readonly screen: 'review'; readonly runId: string; readonly subject?: string; readonly output?: string; readonly view?: 'diff' | 'classic'; readonly base?: 'run' | 'parent' }
  | { readonly screen: 'new'; readonly pipeline?: string }
  | { readonly screen: 'validate'; readonly path?: string };

/**
 * The page a route shows: its screen and run, without the node, tab or form fields.
 * Two routes with the same page key are the same page, so the shell keeps its scroll between them.
 */
export function pageKey(route: Route): string {
  return route.screen === 'run' || route.screen === 'rerun' || route.screen === 'review' ? `${route.screen}/${route.runId}` : route.screen;
}

/**
 * The page a route shows on a phone, where each level is a page of its own: a run, one of its nodes,
 * a review's overview and each subject in it. A tab, a form field, the review base or the pipeline
 * filter stays on the same page.
 */
export function levelKey(route: Route): string {
  switch (route.screen) {
    case 'run':
      return route.node === undefined ? pageKey(route) : `${pageKey(route)}/node/${route.node}`;
    case 'review':
      return route.subject === undefined ? pageKey(route) : `${pageKey(route)}/subject/${route.subject}${route.output === undefined ? '' : `/output/${route.output}`}`;
    default:
      return pageKey(route);
  }
}

/** The route a phone's ‹ goes to: the level above, not the last page. None on a root screen. */
export function parentOf(route: Route): Route | undefined {
  switch (route.screen) {
    case 'run':
      return route.node === undefined ? { screen: 'runs' } : { screen: 'run', runId: route.runId };
    case 'rerun':
      return { screen: 'run', runId: route.runId };
    case 'review':
      return route.subject === undefined
        ? { screen: 'run', runId: route.runId }
        : { screen: 'review', runId: route.runId, ...route.base !== undefined ? { base: route.base } : {} };
    default:
      return undefined;
  }
}

/**
 * Parses and writes `#/…` URLs:
 * `#/` (home), `#/runs?pipeline=`, `#/run/<id>?node=&tab=`, `#/run/<id>/rerun?from=&mode=&fixes=`, `#/run/<id>/review?subject=&output=&view=&base=` (and the older `?pr=`),
 * `#/new?pipeline=`, `#/validate?path=`.
 */
export class HashCodec {
  public parse(hash: string): Route {
    const raw = hash.replace(/^#\/?/, '');
    const [pathPart = '', queryPart = ''] = raw.split('?', 2);
    const query = new URLSearchParams(queryPart);
    const segments = pathPart.split('/').filter(s => s !== '').map(s => safeDecode(s));
    const [first, runId, rest] = segments;
    if (first === 'run' && runId !== undefined) {
      if (rest === 'rerun') {
        const mode = query.get('mode');
        return {
          screen: 'rerun',
          runId,
          ...optional('from', query.get('from')),
          ...mode === 'patch' || mode === 'reforge' ? { mode } : {},
          ...optional('fixes', query.get('fixes')),
        };
      }
      if (rest === 'review') {
        return {
          screen: 'review',
          runId,
          // `pr=` is what review links said before steps could be reviewed; a PR's id is its subject key.
          ...optional('subject', query.get('subject') ?? query.get('pr')),
          ...optional('output', query.get('output')),
          ...query.get('view') === 'classic' ? { view: 'classic' as const } : {},
          ...reviewBase(query.get('base')),
        };
      }
      return { screen: 'run', runId, ...optional('node', query.get('node')), ...optional('tab', query.get('tab')) };
    }
    if (first === 'new') {
      return { screen: 'new', ...optional('pipeline', query.get('pipeline')) };
    }
    if (first === 'validate') {
      return { screen: 'validate', ...optional('path', query.get('path')) };
    }
    if (first === 'runs') {
      return { screen: 'runs', ...optional('pipeline', query.get('pipeline')) };
    }
    return { screen: 'home' };
  }

  public format(route: Route): string {
    switch (route.screen) {
      case 'home':
        return '#/';
      case 'runs':
        return `#/runs${queryOf({ pipeline: route.pipeline })}`;
      case 'run':
        return `#/run/${encodeURIComponent(route.runId)}${queryOf({ node: route.node, tab: route.tab })}`;
      case 'rerun':
        return `#/run/${encodeURIComponent(route.runId)}/rerun${queryOf({ from: route.from, mode: route.mode, fixes: route.fixes })}`;
      case 'review':
        return `#/run/${encodeURIComponent(route.runId)}/review${queryOf({ subject: route.subject, output: route.output, view: route.view, base: route.base })}`;
      case 'new':
        return `#/new${queryOf({ pipeline: route.pipeline })}`;
      case 'validate':
        return `#/validate${queryOf({ path: route.path })}`;
    }
  }
}

/** The current route as a signal, kept in step with `location.hash`. */
export class UiRouter {
  private readonly current: Signal<Route>;
  private readonly sheets: SheetHistory;

  constructor(private readonly codec: HashCodec = new HashCodec()) {
    this.current = signal<Route>(codec.parse(location.hash));
    // First: it may put a URL right before the change is read.
    this.sheets = new SheetHistory(window);
    window.addEventListener('hashchange', () => {
      this.current.value = this.codec.parse(location.hash);
    });
  }

  public get route(): ReadonlySignal<Route> {
    return this.current;
  }

  public href(route: Route): string {
    return this.codec.format(route);
  }

  /** Goes to a route; `replace` rewrites the history entry (e.g. while following a running node). */
  public navigate(route: Route, options: { readonly replace?: boolean } = {}): void {
    const hash = this.codec.format(route);
    if (hash === location.hash) {
      return;
    }
    this.sheets.write(hash, options.replace === true);
    this.current.value = this.codec.parse(hash);
  }

  /** Goes where a link (`#/…`) in a sheet leads. The browser itself would leave the sheet's entry behind it. */
  public follow(href: string): void {
    this.navigate(this.codec.parse(href));
  }

  /** A phone's sheet opened: back calls `close` and stays on the screen. Answers what to call once the sheet is closed. */
  public sheetOpened(close: () => void): () => void {
    return this.sheets.open(close);
  }
}

function optional<K extends string>(key: K, value: string | null): Partial<Record<K, string>> {
  return value === null || value === '' ? {} : { [key]: value } as Record<K, string>;
}

/** `base=run|parent`; any other value reads as none, so the server's default applies. */
function reviewBase(value: string | null): { readonly base?: 'run' | 'parent' } {
  return value === 'run' || value === 'parent' ? { base: value } : {};
}

function queryOf(params: Readonly<Record<string, string | undefined>>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      query.set(key, value);
    }
  }
  return query.size > 0 ? `?${query.toString()}` : '';
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
