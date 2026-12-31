/**
 * @entity notch-shell-protocol
 * @holds The shell ⇄ page contract: the page path `notch.html`; its query parameters `w` and `h` (the notch's width and height in pt) and `real` (1 when the Mac has a notch, 0 when the shell fakes one); the window size the shell gives the page, sized once to the expanded panel (440 pt wide, 176 tall from the top of the screen, wider when the notch and its ears need it); and the hook `window.limnosNotch.setExpanded(bool)` the shell calls through `evaluateJavaScript`.
 * @invariant One direction only, shell → page: the shell owns hover, the page only animates.
 * @invariant The window is sized once and never resizes; the notch is centred in it, top aligned.
 */

/** The page the shell loads from the UI server. */
export const NOTCH_PAGE = 'notch.html';

/** The expanded panel, in pt from the top of the screen. */
export const NOTCH_PANEL = { width: 440, height: 176 } as const;

/** Room on each side of the notch for the ears (the strata, the +n and the banner word). */
export const EAR_ROOM = 96;
/** Rows of the panel below the notch. */
const PANEL_BELOW = NOTCH_PANEL.height - 37;

export interface NotchGeometry {
  /** The notch's width and height in pt. */
  readonly notchWidth: number;
  readonly notchHeight: number;
  /** A real notch hides its pixels; a faked one is drawn, camera and all. */
  readonly real: boolean;
}

/** A 14" MacBook Pro's notch, used when the query says nothing. */
export const DEFAULT_GEOMETRY: NotchGeometry = { notchWidth: 185, notchHeight: 37, real: false };

/** Reads `?w=&h=&real=` as the shell passes them; anything missing or out of range takes the default. */
export function parseNotchQuery(search: string): NotchGeometry {
  const params = new URLSearchParams(search);
  const number = (name: string, fallback: number, min: number, max: number): number => {
    const value = Number(params.get(name));
    return params.has(name) && Number.isFinite(value) && value >= min && value <= max ? Math.round(value) : fallback;
  };
  return {
    notchWidth: number('w', DEFAULT_GEOMETRY.notchWidth, 80, 320),
    notchHeight: number('h', DEFAULT_GEOMETRY.notchHeight, 20, 60),
    real: params.get('real') === '1',
  };
}

/** The window the shell sizes once: the expanded panel, or wider for a wide notch and its ears. */
export function notchWindowSize(geometry: NotchGeometry): { readonly width: number; readonly height: number } {
  const width = Math.max(NOTCH_PANEL.width, geometry.notchWidth + 2 * EAR_ROOM);
  return { width: width + (width % 2), height: Math.max(NOTCH_PANEL.height, geometry.notchHeight + PANEL_BELOW) };
}

/** The hook the page installs on `window`. */
export interface NotchHook {
  setExpanded(expanded: boolean): void;
}
