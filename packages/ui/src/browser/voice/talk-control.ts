/**
 * @mechanic talk-control
 * @responsibility Turn the user holding Space or the hold-to-talk button into exactly one press and one release.
 * @hides The key binding (Space with no modifier, never while focus is in a text field, a control, a link or a dialog, with its default suppressed so it doesn't scroll or click), ignoring key repeat, merging key and button into one hold, releasing when the window loses focus or the page is hidden (a lost keyup must not leave the mic recording), and pointer capture so a drag off the button still releases.
 * @interface `new TalkControl(enabled, { press, release })`: binds Space while `enabled` is true; `hold(event?)` and `letGo()` for the button; `dispose()`.
 * @dependsOn voice-conversation
 * @rejected Key handlers in the overlay component: the focus rules and the lost keyup would live in a view.
 */
import { effect } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';

/** Marks the hold-to-talk button: Space on it is the talk key too. */
export const TALK_BUTTON_ATTRIBUTE = 'data-talk-button';

/** Where Space types, picks or activates something: it is the user's there, not the talk key. */
const INTERACTIVE = [
  'input', 'textarea', 'select', 'button', 'a[href]', 'summary', 'iframe', 'audio[controls]', 'video[controls]',
  '[contenteditable]:not([contenteditable="false"])', '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]',
  '[role=switch]', '[role=tab]', '[role=menuitem]', '[role=option]', '[role=combobox]', '[role=listbox]', '[role=textbox]',
  '[role=searchbox]', '[role=slider]', '[role=spinbutton]', '[role=dialog]', '[role=alertdialog]', 'dialog',
].join(', ');

/** Space belongs to the focused control, except on the talk button itself. */
export function spaceIsTheControls(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) {
    return false;
  }
  if (target.closest(`[${TALK_BUTTON_ATTRIBUTE}]`) !== null) {
    return false;
  }
  return target.closest(INTERACTIVE) !== null;
}

export interface TalkTarget {
  press(): void;
  release(): void;
}

/** The talk key and button, merged into one hold. */
export class TalkControl {
  private key = false;
  private button = false;
  private pressed = false;
  private readonly stopWatching: () => void;

  constructor(
    enabled: ReadonlySignal<boolean>,
    private readonly target: TalkTarget,
    private readonly on: { readonly window: Window; readonly document: Document } = { window, document },
  ) {
    this.stopWatching = effect(() => {
      if (enabled.value) {
        this.bind();
      } else {
        this.unbind();
      }
    });
  }

  /** The button went down: captures the pointer, so letting go anywhere ends the hold. */
  public hold(event?: PointerEvent): void {
    if (event?.currentTarget instanceof Element) {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // A pointer already gone: its pointerup comes anyway.
      }
    }
    this.button = true;
    this.update();
  }

  public letGo(): void {
    this.button = false;
    this.update();
  }

  public dispose(): void {
    this.stopWatching();
    this.unbind();
  }

  private readonly keydown = (event: KeyboardEvent): void => {
    if (!isSpace(event) || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
      return;
    }
    if (spaceIsTheControls(event.target)) {
      return;
    }
    event.preventDefault();
    if (event.repeat || this.key) {
      return;
    }
    this.key = true;
    this.update();
  };

  private readonly keyup = (event: KeyboardEvent): void => {
    if (!isSpace(event) || !this.key) {
      return;
    }
    event.preventDefault();
    this.key = false;
    this.update();
  };

  private readonly letGoOfAll = (): void => {
    this.key = false;
    this.button = false;
    this.update();
  };

  private readonly visibility = (): void => {
    if (this.on.document.hidden) {
      this.letGoOfAll();
    }
  };

  private bound = false;

  private bind(): void {
    if (this.bound) {
      return;
    }
    this.bound = true;
    this.on.window.addEventListener('keydown', this.keydown, true);
    this.on.window.addEventListener('keyup', this.keyup, true);
    this.on.window.addEventListener('blur', this.letGoOfAll);
    this.on.document.addEventListener('visibilitychange', this.visibility);
  }

  private unbind(): void {
    if (!this.bound) {
      return;
    }
    this.bound = false;
    this.on.window.removeEventListener('keydown', this.keydown, true);
    this.on.window.removeEventListener('keyup', this.keyup, true);
    this.on.window.removeEventListener('blur', this.letGoOfAll);
    this.on.document.removeEventListener('visibilitychange', this.visibility);
    this.key = false;
    this.update();
  }

  private update(): void {
    const down = this.key || this.button;
    if (down === this.pressed) {
      return;
    }
    this.pressed = down;
    if (down) {
      this.target.press();
    } else {
      this.target.release();
    }
  }
}

function isSpace(event: KeyboardEvent): boolean {
  return event.code === 'Space' || event.key === ' ';
}
